
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  refundPrivatePendingWalletTx
} from '../services/payments/wallet-refund.service.js';

import {
  getWalletBalance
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

async function reject(operation,code,message) {
  let error;

  try {
    await operation();
  } catch(e) {
    error=e;
  }

  assert.ok(error,'Operazione non bloccata');
  assert.equal(error.code,code);

  if(message) {
    assert.equal(error.message,message);
  }
}

async function fixture(expired=false) {

  await begin(c);

  try {

    const user = Number((await c.query(`
      INSERT INTO public.utente
        (nome,email,tipo,password,ambiente_operativo)
      VALUES ($1,$2,'cliente','test-disabled','test')
      RETURNING id
    `,[
      'WALLET CONCURRENCY V2 TEST',
      randomUUID()+'@example.invalid'
    ])).rows[0].id);

    const ref = randomUUID();

    await c.query(`
      INSERT INTO public.transazioni_wallet
        (utente_id,tipo,importo,riferimento_id)
      VALUES ($1,'RICARICA_WALLET',100,$2)
    `,[user,randomUUID()]);

    await c.query(`
      INSERT INTO public.transazioni_wallet
        (utente_id,tipo,importo,riferimento_id)
      VALUES ($1,'pagamento_corsa',-35,$2)
    `,[user,ref]);

    const id = (await c.query(`
      INSERT INTO public.pending (
        veicolo_id,cliente_id,start_datetime,
        durata,posti_richiesti,tipo_corsa,
        expires_at,stato,prezzo,
        request_id,payment_intent_id
      )
      VALUES (
        6,$1,NOW()+INTERVAL '1 day',
        INTERVAL '30 minutes',1,'privata',
        NOW()+$2::interval,'pending',35,$3,$4
      )
      RETURNING id
    `,[
      user,
      expired ? '-1 minute' : '15 minutes',
      ref,
      'wallet_'+ref
    ])).rows[0].id;

    await commit(c);

    return {user,ref,id};

  } catch(error) {
    await c.query('ROLLBACK');
    throw error;
  }
}

async function verify(f,state,cents,refunds) {

  const result = await c.query(`
    SELECT stato
    FROM public.pending
    WHERE id=$1
  `,[f.id]);

  assert.equal(result.rows[0].stato,state);

  assert.equal(
    (await getWalletBalance(c,f.user)).balanceCents,
    cents
  );

  const count = await c.query(`
    SELECT count(*) AS total
    FROM public.transazioni_wallet
    WHERE tipo='RIMBORSO_CORSA'
      AND riferimento_id=$1
  `,[f.ref]);

  assert.equal(
    Number(count.rows[0].total),
    refunds
  );
}

async function accept(client,f) {

  const locked = await client.query(`
    SELECT stato
    FROM public.pending
    WHERE id=$1
    FOR UPDATE NOWAIT
  `,[f.id]);

  if(locked.rows[0].stato !== 'pending') {
    throw Object.assign(
      new Error('PENDING_NOT_ACTIVE'),
      {code:'PENDING_NOT_ACTIVE'}
    );
  }

  const result = await client.query(`
    UPDATE public.pending
    SET stato='accettata'
    WHERE id=$1 AND stato='pending'
    RETURNING id
  `,[f.id]);

  assert.equal(result.rowCount,1);
}

try {

  await Promise.all([
    c.connect(),x.connect(),y.connect()
  ]);

  for(const client of [c,x,y]) {

    const d = (await client.query(`
      SELECT current_database() AS db,
             host(inet_server_addr()) AS host
    `)).rows[0];

    assert.equal(d.db,'turentu_wallet_concurrency_test');
    assert.equal(d.host,'127.0.0.1');
  }

  pass('Tre connessioni PostgreSQL locali');

  const vehicle = await c.query(`
    SELECT id FROM public.veicolo
    WHERE id=6
      AND ambiente_operativo='test'
      AND abilitato_commercialmente IS FALSE
  `);

  assert.equal(vehicle.rowCount,1);

  pass('Veicolo esclusivamente di test');

  // SCENARIO 1: doppio rimborso.

  const a = await fixture(true);

  await begin(x);
  await begin(y);

  const first = await refundPrivatePendingWalletTx(
    x,a.id,'expired'
  );

  assert.equal(first.alreadyRefunded,false);

  await reject(
    ()=>refundPrivatePendingWalletTx(y,a.id,'expired'),
    '55P03'
  );

  pass('Secondo rimborso concorrente bloccato');

  await y.query('ROLLBACK');
  await commit(x);

  await begin(y);

  const replay = await refundPrivatePendingWalletTx(
    y,a.id,'expired'
  );

  assert.equal(replay.alreadyRefunded,true);

  await commit(y);

  pass('Retry rimborso idempotente');

  await verify(a,'rifiutata',10000,1);

  pass('Un solo accredito effettivo');

  // SCENARIO 2: accettazione prima del rimborso.

  const b = await fixture();

  await begin(x);
  await begin(y);

  await accept(x,b);

  await reject(
    ()=>refundPrivatePendingWalletTx(y,b.id,'rejected'),
    '55P03'
  );

  pass('Rimborso durante accettazione bloccato');

  await y.query('ROLLBACK');
  await commit(x);

  await begin(y);

  await reject(
    ()=>refundPrivatePendingWalletTx(y,b.id,'rejected'),
    'WALLET_REFUND_STATE_CONFLICT'
  );

  await y.query('ROLLBACK');

  pass('Rimborso dopo accettazione bloccato');

  await verify(b,'accettata',6500,0);

  pass('Credito addebitato conservato');

  // SCENARIO 3: rimborso prima dell'accettazione.

  const d = await fixture();

  await begin(x);
  await begin(y);

  await refundPrivatePendingWalletTx(
    x,d.id,'rejected'
  );

  await reject(
    ()=>accept(y,d),
    '55P03'
  );

  pass('Accettazione durante rimborso bloccata');

  await y.query('ROLLBACK');
  await commit(x);

  await begin(y);

  await reject(
    ()=>accept(y,d),
    'PENDING_NOT_ACTIVE'
  );

  await y.query('ROLLBACK');

  pass('Accettazione dopo rimborso bloccata');

  await verify(d,'rifiutata',10000,1);

  pass('Saldo integralmente ripristinato');

  // SCENARIO 4: rollback accettazione.

  const e = await fixture();

  await begin(x);
  await begin(y);

  await accept(x,e);

  await reject(
    ()=>refundPrivatePendingWalletTx(y,e.id,'rejected'),
    '55P03'
  );

  pass('Rimborso attende conclusione accettazione');

  await y.query('ROLLBACK');
  await x.query('ROLLBACK');

  await begin(y);

  await refundPrivatePendingWalletTx(
    y,e.id,'rejected'
  );

  await commit(y);

  await verify(e,'rifiutata',10000,1);

  pass('Rollback accettazione consente rimborso');

  // SCENARIO 5: rollback rimborso.

  const f = await fixture();

  await begin(x);
  await begin(y);

  await refundPrivatePendingWalletTx(
    x,f.id,'rejected'
  );

  await reject(
    ()=>accept(y,f),
    '55P03'
  );

  pass('Accettazione protetta durante rimborso');

  await y.query('ROLLBACK');
  await x.query('ROLLBACK');

  await verify(f,'pending',6500,0);

  pass('Rollback rimborso senza accrediti residui');

  await begin(y);

  await accept(y,f);

  await commit(y);

  await verify(f,'accettata',6500,0);

  pass('Accettazione possibile dopo rollback');

  // SCENARIO 6: worker e amministratore.

  const g = await fixture(true);

  await begin(x);
  await begin(y);

  await refundPrivatePendingWalletTx(
    x,g.id,'expired'
  );

  await reject(
    ()=>refundPrivatePendingWalletTx(y,g.id,'rejected'),
    '55P03'
  );

  pass('Worker e amministratore serializzati');

  await y.query('ROLLBACK');
  await commit(x);

  await begin(y);

  const adminReplay =
    await refundPrivatePendingWalletTx(
      y,g.id,'rejected'
    );

  assert.equal(adminReplay.alreadyRefunded,true);

  await commit(y);

  pass('Rifiuto amministrativo ripetuto idempotente');

  await verify(g,'rifiutata',10000,1);

  pass('Nessun doppio rimborso worker-admin');

  const duplicate = await c.query(`
    SELECT riferimento_id
    FROM public.transazioni_wallet
    WHERE tipo='RIMBORSO_CORSA'
    GROUP BY riferimento_id
    HAVING count(*)>1
  `);

  assert.equal(duplicate.rowCount,0);

  pass('Zero rimborsi duplicati nel database');

  assert.equal(passed,20);

  console.log('RISULTATO '+passed+'/20 PASS');
  console.log('FIXTURE SINTETICHE LOCALI CONSERVATE');
  console.log('NESSUNA CHIAMATA STRIPE');

} finally {

  for(const client of [x,y,c]) {
    await client.query('ROLLBACK').catch(()=>{});
    await client.end().catch(()=>{});
  }

}
