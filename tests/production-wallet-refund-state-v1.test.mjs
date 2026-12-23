
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

const c = new pg.Client({
  connectionString:url.toString(),
  ssl:false
});

let passed = 0;
let transaction = false;

function pass(name) {
  console.log('PASS '+(++passed)+' - '+name);
}

async function reject(operation,code,message) {

  await c.query('SAVEPOINT refund_state_test');

  let error;

  try {
    await operation();
  } catch(e) {
    error=e;
  } finally {
    await c.query(
      'ROLLBACK TO SAVEPOINT refund_state_test'
    );
    await c.query(
      'RELEASE SAVEPOINT refund_state_test'
    );
  }

  assert.ok(error,'Operazione non bloccata');
  assert.equal(error.code,code);

  if(message) {
    assert.equal(error.message,message);
  }
}

async function fixture({
  expired=false,
  createPending=true,
  state='pending',
  pendingAmount=50
}={}) {

  const user = (await c.query(`
    INSERT INTO public.utente (
      nome,email,tipo,password,ambiente_operativo
    )
    VALUES (
      'WALLET REFUND STATE TEST',
      $1,'cliente','test-disabled','test'
    )
    RETURNING id
  `,[randomUUID()+'@example.invalid'])).rows[0].id;

  const ref = randomUUID();

  await c.query(`
    INSERT INTO public.transazioni_wallet (
      utente_id,tipo,importo,riferimento_id
    )
    VALUES ($1,'RICARICA_WALLET',100,$2)
  `,[user,randomUUID()]);

  await c.query(`
    INSERT INTO public.transazioni_wallet (
      utente_id,tipo,importo,riferimento_id
    )
    VALUES ($1,'pagamento_corsa',-50,$2)
  `,[user,ref]);

  let id = null;

  if(createPending) {

    const result = await c.query(`
      INSERT INTO public.pending (
        veicolo_id,cliente_id,start_datetime,
        durata,posti_richiesti,tipo_corsa,
        expires_at,stato,prezzo,
        request_id,payment_intent_id
      )
      VALUES (
        6,$1,NOW()+INTERVAL '1 day',
        INTERVAL '30 minutes',1,'privata',
        NOW()+$2::interval,$3,$4,$5,$6
      )
      RETURNING id
    `,[
      user,
      expired ? '-1 minute' : '15 minutes',
      state,
      pendingAmount,
      ref,
      'wallet_'+ref
    ]);

    id = result.rows[0].id;
  }

  return {user,ref,id};
}

async function directRefund(f) {

  return c.query(`
    INSERT INTO public.transazioni_wallet (
      utente_id,tipo,importo,riferimento_id
    )
    VALUES ($1,'RIMBORSO_CORSA',50,$2)
    RETURNING id
  `,[f.user,f.ref]);
}

async function verify(f,state,balance,refunds) {

  if(f.id !== null) {

    const result = await c.query(`
      SELECT stato
      FROM public.pending
      WHERE id=$1
    `,[f.id]);

    assert.equal(result.rows[0].stato,state);
  }

  const wallet = await getWalletBalance(c,f.user);

  assert.equal(wallet.balanceCents,balance);

  const count = await c.query(`
    SELECT count(*)::int AS totale
    FROM public.transazioni_wallet
    WHERE tipo='RIMBORSO_CORSA'
      AND riferimento_id=$1
  `,[f.ref]);

  assert.equal(count.rows[0].totale,refunds);
}

try {

  await c.connect();

  const db = (await c.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `)).rows[0];

  assert.equal(db.db,'turentu_wallet_concurrency_test');
  assert.equal(db.host,'127.0.0.1');

  pass('Database esclusivamente locale');

  const sql = fs.readFileSync(
    'migrations/128_wallet_refund_state_protection.sql',
    'utf8'
  );

  assert.match(sql,/COMMIT;\s*$/);

  transaction=true;

  await c.query(sql.replace(/COMMIT;\s*$/,''));

  pass('Migrazione 128 temporanea applicata');

  const vehicle = await c.query(`
    SELECT id
    FROM public.veicolo
    WHERE id=6
      AND ambiente_operativo='test'
      AND abilitato_commercialmente IS FALSE
  `);

  assert.equal(vehicle.rowCount,1);

  pass('Veicolo sintetico non commerciale');

  // Rimborso senza richiesta associata.

  const orphan = await fixture({
    createPending:false
  });

  await reject(
    ()=>directRefund(orphan),
    '23514',
    'WALLET_REFUND_PENDING_NOT_FOUND'
  );

  pass('Rimborso senza richiesta bloccato');

  await verify(orphan,null,5000,0);

  pass('Saldo invariato dopo rimborso orfano');

  // Rimborso dopo accettazione.

  const accepted = await fixture();

  await c.query(`
    UPDATE public.pending
    SET stato='accettata'
    WHERE id=$1
  `,[accepted.id]);

  await reject(
    ()=>directRefund(accepted),
    '23514',
    'WALLET_REFUND_OPERATIONAL_STATE_CONFLICT'
  );

  pass('Rimborso diretto dopo accettazione bloccato');

  await verify(accepted,'accettata',5000,0);

  pass('Addebito corsa accettata conservato');

  // Importo richiesta incoerente.

  const wrongAmount = await fixture({
    pendingAmount:60
  });

  await reject(
    ()=>directRefund(wrongAmount),
    '23514',
    'WALLET_REFUND_PENDING_AMOUNT_CONFLICT'
  );

  pass('Importo richiesta incoerente bloccato');

  // Rimborso senza rifiuto contestuale.

  const incomplete = await fixture();

  await reject(
    async()=>{

      await directRefund(incomplete);

      await c.query(`
        SET CONSTRAINTS
          wallet_refund_final_state_guard_trg
        IMMEDIATE
      `);

    },
    '23514',
    'WALLET_REFUND_FINAL_STATE_CONFLICT'
  );

  pass('Rimborso senza rifiuto contestuale bloccato');

  await verify(incomplete,'pending',5000,0);

  pass('Rollback rimborso incompleto verificato');

  // Rimborso legittimo per scadenza.

  const expired = await fixture({
    expired:true
  });

  const result = await refundPrivatePendingWalletTx(
    c,expired.id,'expired'
  );

  assert.equal(result.alreadyRefunded,false);

  pass('Servizio rimborso scadenza compatibile');

  await verify(expired,'rifiutata',10000,1);

  pass('Saldo integralmente ripristinato');

  // Replay idempotente.

  const replay = await refundPrivatePendingWalletTx(
    c,expired.id,'expired'
  );

  assert.equal(replay.alreadyRefunded,true);

  pass('Replay rimborso idempotente');

  await verify(expired,'rifiutata',10000,1);

  pass('Nessun secondo accredito');

  // Rimborso legittimo per rifiuto.

  const rejected = await fixture();

  await refundPrivatePendingWalletTx(
    c,rejected.id,'rejected'
  );

  await verify(rejected,'rifiutata',10000,1);

  pass('Rimborso per rifiuto compatibile');

  // SQL diretto coerente nella stessa transazione.

  const atomic = await fixture();

  await directRefund(atomic);

  await c.query(`
    UPDATE public.pending
    SET stato='rifiutata'
    WHERE id=$1
  `,[atomic.id]);

  await verify(atomic,'rifiutata',10000,1);

  pass('Rimborso e rifiuto atomici coerenti');

  // Riattivazione dopo rimborso.

  await reject(
    ()=>c.query(`
      UPDATE public.pending
      SET stato='accettata'
      WHERE id=$1
    `,[atomic.id]),
    '55000',
    'PENDING_WALLET_ALREADY_REFUNDED'
  );

  pass('Riattivazione dopo rimborso bloccata');

  // Controllo finale vincoli differiti.

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli differiti verificati');

  const triggers = await c.query(`
    SELECT tgname,tgenabled,
           tgdeferrable,tginitdeferred
    FROM pg_trigger
    WHERE tgrelid=
          'public.transazioni_wallet'::regclass
      AND tgname IN (
        'wallet_refund_state_guard_trg',
        'wallet_refund_final_state_guard_trg'
      )
  `);

  assert.equal(triggers.rowCount,2);

  assert.ok(
    triggers.rows.every(r=>r.tgenabled==='O')
  );

  const deferred = triggers.rows.find(
    r=>r.tgname==='wallet_refund_final_state_guard_trg'
  );

  assert.equal(deferred.tgdeferrable,true);
  assert.equal(deferred.tginitdeferred,true);

  pass('Entrambi i trigger attivi e validi');

  assert.equal(passed,19);

  console.log('RISULTATO '+passed+'/19 PASS');

} finally {

  try {

    if(transaction) {
      await c.query('ROLLBACK');
      console.log('ROLLBACK ESEGUITO');
    }

  } finally {
    await c.end();
  }
}
