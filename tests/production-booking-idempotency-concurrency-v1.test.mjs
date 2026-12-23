
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  claimBookingIdempotencyTx,
  completeWalletBookingTx
} from '../services/payments/booking-idempotency.service.js';

import {
  getWalletBalance,
  lockWalletUser
} from '../services/payments/wallet-balance.service.js';

const url = new URL(process.env.DATABASE_URL);

assert.equal(url.hostname,'127.0.0.1');

url.pathname = '/turentu_wallet_concurrency_test';

const config = {
  connectionString:url.toString(),
  ssl:false
};

const c = new pg.Client(config);
const x = new pg.Client(config);
const y = new pg.Client(config);

let passed = 0;

function pass(name) {
  console.log('PASS '+(++passed)+' - '+name);
}

async function begin(client) {
  await client.query(
    'BEGIN ISOLATION LEVEL READ COMMITTED'
  );

  await client.query(
    "SET LOCAL lock_timeout='1500ms'"
  );

  await client.query(
    "SET LOCAL statement_timeout='10000ms'"
  );
}

async function commit(client) {
  await client.query('SET CONSTRAINTS ALL IMMEDIATE');

  const result = await client.query('COMMIT');

  assert.equal(result.command,'COMMIT');
}

async function fixture() {
  await begin(c);

  try {
    const userId = Number((await c.query(`
      INSERT INTO public.utente
        (nome,email,tipo,password,ambiente_operativo)
      VALUES ($1,$2,'cliente','test-disabled','test')
      RETURNING id
    `,[
      'BOOKING IDEMPOTENCY TEST',
      randomUUID()+'@example.invalid'
    ])).rows[0].id);

    await c.query(`
      INSERT INTO public.transazioni_wallet
        (utente_id,tipo,importo,riferimento_id)
      VALUES ($1,'RICARICA_WALLET',100,$2)
    `,[userId,randomUUID()]);

    await commit(c);

    return {
      userId,
      key:randomUUID(),
      method:'wallet',
      body:{
        type:'privata',
        prezzo:50,
        usaWallet:true,
        slots:[{id:'synthetic-test'}]
      }
    };

  } catch(error) {
    await c.query('ROLLBACK');
    throw error;
  }
}

async function execute(client,args) {

  const claim = await claimBookingIdempotencyTx(
    client,args
  );

  if(claim.replay) {
    return claim;
  }

  await lockWalletUser(client,args.userId);

  const balance = await getWalletBalance(
    client,args.userId
  );

  assert.ok(balance.availableCents >= 5000);

  const ref = claim.record.request_id;

  await client.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id,tipo,importo,riferimento_id)
    VALUES ($1,'pagamento_corsa',-50,$2)
  `,[args.userId,ref]);

  const pending = (await client.query(`
    INSERT INTO public.pending (
      veicolo_id,cliente_id,start_datetime,
      durata,posti_richiesti,tipo_corsa,
      expires_at,stato,prezzo,
      request_id,payment_intent_id
    )
    VALUES (
      6,$1,NOW()+INTERVAL '1 day',
      INTERVAL '30 minutes',1,'privata',
      NOW()+INTERVAL '15 minutes',
      'pending',50,$2,$3
    )
    RETURNING id
  `,[args.userId,ref,'wallet_'+ref])).rows[0];

  const record = await completeWalletBookingTx(
    client,{
      userId:args.userId,
      key:args.key,
      requestId:ref,
      pendingId:pending.id,
      amountCents:5000
    }
  );

  return {replay:false,record};
}

async function verify(args,debits,pendings,records,cents) {

  const counts = (await c.query(`
    SELECT
      (SELECT count(*) FROM public.transazioni_wallet
       WHERE utente_id=$1
         AND tipo='pagamento_corsa') AS debits,

      (SELECT count(*) FROM public.pending
       WHERE cliente_id=$1) AS pendings,

      (SELECT count(*) FROM public.booking_idempotency
       WHERE cliente_id=$1) AS records
  `,[args.userId])).rows[0];

  assert.equal(Number(counts.debits),debits);
  assert.equal(Number(counts.pendings),pendings);
  assert.equal(Number(counts.records),records);

  assert.equal(
    (await getWalletBalance(c,args.userId)).balanceCents,
    cents
  );
}

try {

  await Promise.all([
    c.connect(),x.connect(),y.connect()
  ]);

  for(const client of [c,x,y]) {
    const db = (await client.query(`
      SELECT current_database() AS db,
             host(inet_server_addr()) AS host
    `)).rows[0];

    assert.equal(
      db.db,'turentu_wallet_concurrency_test'
    );

    assert.equal(db.host,'127.0.0.1');
  }

  pass('Tre connessioni PostgreSQL locali verificate');

  // SCENARIO 1: doppia richiesta simultanea.

  const a = await fixture();

  await begin(x);

  const first = await execute(x,a);

  assert.equal(first.replay,false);
  assert.equal(first.record.stato,'completata');

  pass('Prima richiesta completata nella transazione');

  await begin(y);

  await assert.rejects(
    ()=>execute(y,a),
    e=>e.code==='55P03'
  );

  await y.query('ROLLBACK');

  pass('Richiesta concorrente bloccata dal lock');

  await verify(a,0,0,0,10000);

  pass('Nessun addebito visibile prima del commit');

  await commit(x);

  await verify(a,1,1,1,5000);

  pass('Commit atomico di addebito pending e registro');

  await begin(y);

  const replay = await execute(y,a);

  assert.equal(replay.replay,true);

  pass('Retry riconosciuto come replay');

  assert.equal(
    replay.record.request_id,
    first.record.request_id
  );

  pass('Riferimento finanziario originale conservato');

  assert.equal(
    replay.record.pending_id,
    first.record.pending_id
  );

  pass('Prenotazione originale recuperata');

  await commit(y);

  await verify(a,1,1,1,5000);

  pass('Doppio addebito impedito');

  // SCENARIO 2: stessa chiave, payload modificato.

  await begin(y);

  await assert.rejects(
    ()=>execute(y,{
      ...a,
      body:{...a.body,prezzo:60}
    }),
    e=>e.code==='BOOKING_IDEMPOTENCY_PAYLOAD_CONFLICT'
  );

  await y.query('ROLLBACK');

  pass('Modifica importo con stessa chiave bloccata');

  await verify(a,1,1,1,5000);

  pass('Saldo invariato dopo conflitto');

  // SCENARIO 3: rollback completo.

  const b = await fixture();

  await begin(x);

  const aborted = await execute(x,b);

  assert.equal(aborted.replay,false);

  await x.query('ROLLBACK');

  await verify(b,0,0,0,10000);

  pass('Rollback annulla addebito pending e registro');

  await begin(y);

  const retried = await execute(y,b);

  assert.equal(retried.replay,false);

  pass('Nuovo tentativo consentito dopo rollback');

  assert.notEqual(
    retried.record.request_id,
    aborted.record.request_id
  );

  pass('Riferimento del tentativo annullato non riutilizzato');

  await commit(y);

  await verify(b,1,1,1,5000);

  pass('Retry dopo rollback produce un solo addebito');

  // SCENARIO 4: timeout dopo commit simulato.

  const d = await fixture();

  await begin(x);

  const original = await execute(x,d);

  await commit(x);

  // Simulazione: risposta HTTP originale non ricevuta.

  await begin(y);

  const recovered = await execute(y,d);

  assert.equal(recovered.replay,true);

  assert.equal(
    recovered.record.request_id,
    original.record.request_id
  );

  await commit(y);

  pass('Esito recuperato dopo perdita risposta simulata');

  await verify(d,1,1,1,5000);

  pass('Nessun secondo addebito dopo commit');

  // SCENARIO 5: protezione esito completato.

  await begin(x);

  await assert.rejects(
    ()=>x.query(`
      UPDATE public.booking_idempotency
      SET importo_cents=6000
      WHERE cliente_id=$1
        AND idempotency_key=$2
    `,[d.userId,d.key]),
    e=>e.code==='55000'
  );

  await x.query('ROLLBACK');

  pass('Importo completato immutabile');

  await begin(x);

  await assert.rejects(
    ()=>x.query(`
      UPDATE public.booking_idempotency
      SET stato='in_elaborazione'
      WHERE cliente_id=$1
        AND idempotency_key=$2
    `,[d.userId,d.key]),
    e=>e.code==='55000'
  );

  await x.query('ROLLBACK');

  pass('Richiesta completata non riapribile');

  await verify(d,1,1,1,5000);

  pass('Integrita finanziaria finale confermata');

  assert.equal(passed,20);

  console.log('RISULTATO '+passed+'/20 PASS');

} catch(error) {

  console.error('FAIL:',error);
  process.exitCode=1;

} finally {

  for(const client of [c,x,y]) {
    try {
      await client.query('ROLLBACK');
    } catch {}
  }

  await Promise.allSettled([
    c.end(),x.end(),y.end()
  ]);

  console.log('CONNESSIONI CHIUSE');
  console.log('FIXTURE SINTETICHE CONSERVATE NEL DB LOCALE');
}
