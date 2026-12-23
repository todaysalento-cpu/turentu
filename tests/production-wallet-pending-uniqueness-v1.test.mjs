
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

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

async function reject(operation,code) {

  await c.query('SAVEPOINT wallet_test');

  let error;

  try {
    await operation();
  } catch(e) {
    error=e;
  } finally {
    await c.query('ROLLBACK TO SAVEPOINT wallet_test');
    await c.query('RELEASE SAVEPOINT wallet_test');
  }

  assert.ok(error,'Operazione non bloccata');
  assert.equal(error.code,code);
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
    'migrations/127_wallet_pending_uniqueness.sql',
    'utf8'
  );

  assert.match(sql,/COMMIT;\s*$/);

  transaction=true;

  await c.query(
    sql.replace(/COMMIT;\s*$/,'')
  );

  pass('Migrazione 127 temporanea applicata');

  const user = (await c.query(`
    INSERT INTO public.utente (
      nome,email,tipo,password,ambiente_operativo
    )
    VALUES (
      'WALLET UNIQUENESS TEST',
      $1,'cliente','test-disabled','test'
    )
    RETURNING id
  `,[randomUUID()+'@example.invalid'])).rows[0].id;

  const vehicle = await c.query(`
    SELECT id FROM public.veicolo
    WHERE id=6
      AND ambiente_operativo='test'
      AND abilitato_commercialmente IS FALSE
  `);

  assert.equal(vehicle.rowCount,1);

  pass('Veicolo sintetico non commerciale');

  async function insertPending(ref,intent) {

    return c.query(`
      INSERT INTO public.pending (
        veicolo_id,
        cliente_id,
        start_datetime,
        durata,
        posti_richiesti,
        tipo_corsa,
        expires_at,
        stato,
        prezzo,
        request_id,
        payment_intent_id
      )
      VALUES (
        6,$1,
        NOW()+INTERVAL '1 day',
        INTERVAL '30 minutes',
        1,'privata',
        NOW()+INTERVAL '15 minutes',
        'pending',50,$2,$3
      )
      RETURNING id
    `,[user,ref,intent]);
  }

  const ref = randomUUID();
  const intent = 'wallet_'+ref;

  const first = await insertPending(ref,intent);

  assert.equal(first.rowCount,1);

  pass('Riferimento Wallet valido consentito');

  await reject(
    ()=>insertPending(ref,intent),
    '23505'
  );

  pass('Richiesta Wallet duplicata bloccata');

  await reject(
    ()=>insertPending(randomUUID(),intent),
    '23514'
  );

  pass('Request ID incoerente bloccato');

  await reject(
    ()=>insertPending(null,intent),
    '23514'
  );

  pass('Request ID mancante bloccato');

  await reject(
    ()=>insertPending(randomUUID(),'wallet_invalid'),
    '23514'
  );

  pass('Riferimento Wallet malformato bloccato');

  const ref2 = randomUUID();

  const second = await insertPending(
    ref2,'wallet_'+ref2
  );

  assert.equal(second.rowCount,1);

  pass('Seconda richiesta Wallet indipendente consentita');

  const stripeRef = randomUUID();

  const stripe = await insertPending(
    stripeRef,
    'pi_test_'+randomUUID().replaceAll('-','')
  );

  assert.equal(stripe.rowCount,1);

  pass('Richiesta Stripe ordinaria consentita');

  const count = await c.query(`
    SELECT count(*)::int AS totale
    FROM public.pending
    WHERE request_id=$1
      AND left(payment_intent_id,7)='wallet_'
  `,[ref]);

  assert.equal(count.rows[0].totale,1);

  pass('Unica richiesta Wallet conservata');

  const indexes = await c.query(`
    SELECT indexname
    FROM pg_indexes
    WHERE schemaname='public'
      AND tablename='pending'
      AND indexname IN (
        'wallet_pending_reference_unique_idx',
        'wallet_pending_request_unique_idx'
      )
  `);

  assert.equal(indexes.rowCount,2);

  pass('Entrambi gli indici presenti');

  const constraint = await c.query(`
    SELECT convalidated
    FROM pg_constraint
    WHERE conrelid='public.pending'::regclass
      AND conname='wallet_pending_reference_integrity_chk'
  `);

  assert.equal(constraint.rowCount,1);
  assert.equal(constraint.rows[0].convalidated,true);

  pass('Vincolo integrità validato');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli PostgreSQL verificati');

  assert.equal(passed,14);

  console.log('RISULTATO '+passed+'/14 PASS');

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
