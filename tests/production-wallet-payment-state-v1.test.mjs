
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  refundPrivatePendingWalletTx
} from '../services/payments/wallet-refund.service.js';

const url = new URL(process.env.DATABASE_URL);

assert.equal(url.hostname,'127.0.0.1');

url.pathname = '/turentu_wallet_concurrency_test';

const c = new pg.Client({
  connectionString:url.toString(),
  ssl:false
});

let passed = 0;
let transaction = false;
let sequence = 0;

function pass(name) {
  console.log('PASS '+(++passed)+' - '+name);
}

async function reject(operation,code,message) {

  await c.query('SAVEPOINT payment_state_test');

  let error;

  try {
    await operation();
  } catch(e) {
    error=e;
  } finally {
    await c.query(
      'ROLLBACK TO SAVEPOINT payment_state_test'
    );
    await c.query(
      'RELEASE SAVEPOINT payment_state_test'
    );
  }

  assert.ok(error,'Operazione non bloccata');
  assert.equal(error.code,code);

  if(message) {
    assert.equal(error.message,message);
  }
}

async function fixture({
  createPending=true,
  state='pending'
}={}) {

  const user = (await c.query(`
    INSERT INTO public.utente (
      nome,email,tipo,password,ambiente_operativo
    )
    VALUES (
      'WALLET PAYMENT STATE TEST',
      $1,'cliente','test-disabled','test'
    )
    RETURNING id
  `,[randomUUID()+'@example.invalid'])).rows[0].id;

  const ref = randomUUID();
  const intent = 'wallet_'+ref;

  const startAt = new Date(
    Date.now()+86400000+(++sequence)*3600000
  ).toISOString();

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

  let pendingId = null;

  if(createPending) {

    pendingId = (await c.query(`
      INSERT INTO public.pending (
        veicolo_id,cliente_id,start_datetime,
        durata,posti_richiesti,tipo_corsa,
        expires_at,stato,prezzo,
        request_id,payment_intent_id
      )
      VALUES (
        6,$1,$2,
        INTERVAL '30 minutes',1,'privata',
        NOW()+INTERVAL '15 minutes',
        $3,50,$4,$5
      )
      RETURNING id
    `,[user,startAt,state,ref,intent])).rows[0].id;
  }

  const ride = (await c.query(`
    INSERT INTO public.corse (
      veicolo_id,start_datetime,durata,
      tipo_corsa,stato,prezzo_fisso,
      posti_totali,posti_disponibili,
      posti_prenotati,distanza
    )
    VALUES (
      6,$1,INTERVAL '30 minutes',
      'privata','accettata',50,
      4,3,1,10
    )
    RETURNING id
  `,[startAt])).rows[0].id;

  const booking = (await c.query(`
    INSERT INTO public.prenotazioni (
      corsa_id,cliente_id,posti_prenotati,
      posti_richiesti,prezzo_totale,
      start_offset,end_offset,km_utente
    )
    VALUES ($1,$2,1,1,50,0,10,10)
    RETURNING id
  `,[ride,user])).rows[0].id;

  return {
    user,ref,intent,pendingId,ride,booking
  };
}

async function accept(f) {

  await c.query(`
    UPDATE public.pending
    SET stato='accettata'
    WHERE id=$1
  `,[f.pendingId]);

  await c.query(`
    UPDATE public.pending
    SET corsa_id=$2
    WHERE id=$1
  `,[f.pendingId,f.ride]);
}

async function insertPayment(f,intent=f.intent) {

  return c.query(`
    INSERT INTO public.pagamenti (
      prenotazione_id,corsa_id,importo,
      stato,stripe_payment_intent,currency
    )
    VALUES ($1,$2,50,'autorizzazione',$3,'eur')
    RETURNING id
  `,[f.booking,f.ride,intent]);
}

async function countPayments(f) {

  const result = await c.query(`
    SELECT count(*)::int AS totale
    FROM public.pagamenti
    WHERE stripe_payment_intent=$1
  `,[f.intent]);

  return result.rows[0].totale;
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
    'migrations/129_wallet_payment_state_integrity.sql',
    'utf8'
  );

  assert.match(sql,/COMMIT;\s*$/);

  transaction=true;

  await c.query(sql.replace(/COMMIT;\s*$/,''));

  pass('Migrazione 129 temporanea applicata');

  const vehicle = await c.query(`
    SELECT id FROM public.veicolo
    WHERE id=6
      AND ambiente_operativo='test'
      AND abilitato_commercialmente IS FALSE
  `);

  assert.equal(vehicle.rowCount,1);

  pass('Veicolo sintetico non commerciale');

  // Pagamento senza richiesta.

  const orphan = await fixture({
    createPending:false
  });

  await reject(
    ()=>insertPayment(orphan),
    '23514',
    'WALLET_PAYMENT_PENDING_NOT_FOUND'
  );

  pass('Pagamento senza richiesta bloccato');

  assert.equal(await countPayments(orphan),0);

  pass('Nessun pagamento orfano registrato');

  // Richiesta non ancora accettata.

  const pending = await fixture();

  await reject(
    ()=>insertPayment(pending),
    '23514',
    'WALLET_PAYMENT_PENDING_STATE_CONFLICT'
  );

  pass('Pagamento prima accettazione bloccato');

  // Accettazione regolare.

  await accept(pending);

  const payment = await insertPayment(pending);

  assert.equal(payment.rowCount,1);

  pass('Pagamento dopo accettazione consentito');

  assert.equal(await countPayments(pending),1);

  pass('Pagamento correttamente registrato');

  // Tentativo di duplicazione.

  await reject(
    ()=>insertPayment(pending),
    '23505'
  );

  pass('Pagamento Wallet duplicato bloccato');

  // Rimborso dopo accettazione.

  await reject(
    ()=>c.query(`
      INSERT INTO public.transazioni_wallet (
        utente_id,tipo,importo,riferimento_id
      )
      VALUES ($1,'RIMBORSO_CORSA',50,$2)
    `,[pending.user,pending.ref]),
    '23514',
    'WALLET_REFUND_OPERATIONAL_STATE_CONFLICT'
  );

  pass('Rimborso dopo pagamento bloccato');

  // Richiesta rimborsata.

  const refunded = await fixture();

  await refundPrivatePendingWalletTx(
    c,refunded.pendingId,'rejected'
  );

  pass('Rimborso legittimo compatibile');

  await reject(
    ()=>insertPayment(refunded),
    '23514',
    'WALLET_PAYMENT_ALREADY_REFUNDED'
  );

  pass('Pagamento dopo rimborso bloccato');

  assert.equal(await countPayments(refunded),0);

  pass('Nessun pagamento dopo rimborso registrato');

  // Richiesta rifiutata senza rimborso.
  // Fixture sintetica inserita direttamente.

  const rejected = await fixture({
    state:'rifiutata'
  });

  await reject(
    ()=>insertPayment(rejected),
    '23514',
    'WALLET_PAYMENT_PENDING_STATE_CONFLICT'
  );

  pass('Pagamento richiesta rifiutata bloccato');

  // Compatibilita Stripe ordinario.

  const stripe = await fixture({
    createPending:false
  });

  const stripePayment = await insertPayment(
    stripe,
    'pi_test_'+randomUUID().replaceAll('-','')
  );

  assert.equal(stripePayment.rowCount,1);

  pass('Pagamento Stripe ordinario consentito');

  // Controllo importo registrato.

  const saved = await c.query(`
    SELECT importo,stato
    FROM public.pagamenti
    WHERE id=$1
  `,[payment.rows[0].id]);

  assert.equal(Number(saved.rows[0].importo),50);
  assert.equal(saved.rows[0].stato,'autorizzazione');

  pass('Importo originale e stato conservati');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli differiti verificati');

  const trigger = await c.query(`
    SELECT tgenabled
    FROM pg_trigger
    WHERE tgrelid='public.pagamenti'::regclass
      AND tgname='wallet_payment_state_guard_trg'
  `);

  assert.equal(trigger.rowCount,1);
  assert.equal(trigger.rows[0].tgenabled,'O');

  pass('Trigger integrita pagamenti attivo');

  assert.equal(passed,18);

  console.log('RISULTATO '+passed+'/18 PASS');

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
