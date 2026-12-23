
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  bookingRequestHash,
  validateBookingIdempotencyKey,
  claimBookingIdempotencyTx,
  completeWalletBookingTx
} from '../services/payments/booking-idempotency.service.js';

const url = new URL(process.env.DATABASE_URL);

if(url.hostname !== '127.0.0.1') {
  throw new Error('DATABASE NON LOCALE');
}

url.pathname = '/turentu_wallet_concurrency_test';

const client = new pg.Client({
  connectionString:url.toString(),
  ssl:false
});

let passed = 0;

function pass(name) {
  console.log('PASS '+(++passed)+' - '+name);
}

async function rejects(name,fn,code) {
  await client.query('SAVEPOINT idem_test');

  try {
    await assert.rejects(fn,e=>e.code===code);
    pass(name);
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT idem_test');
    await client.query('RELEASE SAVEPOINT idem_test');
  }
}

await client.connect();

try {
  const db = (await client.query(
    'SELECT current_database() AS db,host(inet_server_addr()) AS host'
  )).rows[0];

  assert.equal(db.db,'turentu_wallet_concurrency_test');
  assert.equal(db.host,'127.0.0.1');

  pass('Database locale verificato');

  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  const schema = await client.query('SELECT to_regclass($1) AS relation',['public.booking_idempotency']);
  assert.ok(schema.rows[0].relation);
  pass('Migrazione 130 gia installata');

  const users = (await client.query(`
    SELECT id FROM public.utente
    WHERE ambiente_operativo='test'
    ORDER BY id
    LIMIT 2
  `)).rows;

  assert.equal(users.length,2);

  const userId = users[0].id;
  const otherUserId = users[1].id;

  pass('Intestatari sintetici disponibili');

  const key = randomUUID();

  const body = {
    type:'privata',
    prezzo:50,
    usaWallet:true,
    slots:[{id:'test-slot'}]
  };

  const args = {
    userId,
    key,
    body,
    method:'wallet'
  };

  assert.equal(
    bookingRequestHash({a:1,b:2}),
    bookingRequestHash({b:2,a:1})
  );

  pass('Hash canonico indipendente da ordine campi');

  assert.notEqual(
    bookingRequestHash(body),
    bookingRequestHash({...body,prezzo:51})
  );

  pass('Hash sensibile a modifica importo');

  assert.notEqual(
    bookingRequestHash(body),
    bookingRequestHash({...body,usaWallet:false})
  );

  pass('Hash sensibile a metodo pagamento');

  assert.equal(
    validateBookingIdempotencyKey(key.toUpperCase()),
    key
  );

  pass('Normalizzazione chiave UUID');

  await rejects(
    'Chiave non valida bloccata',
    ()=>claimBookingIdempotencyTx(
      client,{...args,key:'invalid'}
    ),
    'BOOKING_IDEMPOTENCY_KEY_INVALID'
  );

  const first = await claimBookingIdempotencyTx(
    client,args
  );

  assert.equal(first.replay,false);
  assert.equal(first.record.stato,'in_elaborazione');

  pass('Prima richiesta registrata');

  await rejects(
    'Richiesta in elaborazione non duplicata',
    ()=>claimBookingIdempotencyTx(client,args),
    'BOOKING_IDEMPOTENCY_IN_PROGRESS'
  );

  await rejects(
    'Stessa chiave con importo diverso bloccata',
    ()=>claimBookingIdempotencyTx(client,{
      ...args,
      body:{...body,prezzo:51}
    }),
    'BOOKING_IDEMPOTENCY_PAYLOAD_CONFLICT'
  );

  await rejects(
    'Metodo Stripe non ancora supportato',
    ()=>claimBookingIdempotencyTx(client,{
      ...args,
      method:'stripe'
    }),
    'BOOKING_IDEMPOTENCY_METHOD_UNSUPPORTED'
  );

  const other = await claimBookingIdempotencyTx(
    client,{...args,userId:otherUserId}
  );

  assert.equal(other.replay,false);

  assert.notEqual(
    other.record.request_id,
    first.record.request_id
  );

  pass('Stessa chiave per clienti diversi isolata');

  await rejects(
    'Completamento senza addebito e pending bloccato',
    ()=>completeWalletBookingTx(client,{
      userId,
      key,
      requestId:first.record.request_id,
      pendingId:-1,
      amountCents:5000
    }),
    'BOOKING_IDEMPOTENCY_FINANCIAL_CONFLICT'
  );

  await rejects(
    'Importo zero bloccato',
    ()=>completeWalletBookingTx(client,{
      userId,
      key,
      requestId:first.record.request_id,
      pendingId:-1,
      amountCents:0
    }),
    'BOOKING_IDEMPOTENCY_AMOUNT_INVALID'
  );

  await rejects(
    'Identita richiesta immutabile',
    ()=>client.query(`
      UPDATE public.booking_idempotency
      SET request_id=$1
      WHERE cliente_id=$2
        AND idempotency_key=$3
    `,[randomUUID(),userId,key]),
    '55000'
  );

  await rejects(
    'Hash richiesta immutabile',
    ()=>client.query(`
      UPDATE public.booking_idempotency
      SET request_hash=$1
      WHERE cliente_id=$2
        AND idempotency_key=$3
    `,['a'.repeat(64),userId,key]),
    '55000'
  );

  await rejects(
    'Cancellazione registro bloccata',
    ()=>client.query(`
      DELETE FROM public.booking_idempotency
      WHERE cliente_id=$1
        AND idempotency_key=$2
    `,[userId,key]),
    '55000'
  );

  await rejects(
    'Truncate registro bloccato',
    ()=>client.query(
      'TRUNCATE public.booking_idempotency'
    ),
    '55000'
  );

  await client.query('SAVEPOINT rollback_claim');

  const rollbackArgs = {
    ...args,
    key:randomUUID()
  };

  const temporary = await claimBookingIdempotencyTx(
    client,rollbackArgs
  );

  await client.query(
    'ROLLBACK TO SAVEPOINT rollback_claim'
  );

  await client.query(
    'RELEASE SAVEPOINT rollback_claim'
  );

  const retry = await claimBookingIdempotencyTx(
    client,rollbackArgs
  );

  assert.equal(retry.replay,false);

  assert.notEqual(
    retry.record.request_id,
    temporary.record.request_id
  );

  pass('Tentativo ripetibile dopo rollback');

  await client.query(`
    UPDATE public.booking_idempotency
    SET stato='da_riconciliare'
    WHERE cliente_id=$1
      AND idempotency_key=$2
  `,[userId,key]);

  await rejects(
    'Richiesta da riconciliare non ripetibile',
    ()=>claimBookingIdempotencyTx(client,args),
    'BOOKING_IDEMPOTENCY_RECONCILIATION_REQUIRED'
  );

  await rejects(
    'Riapertura riconciliazione bloccata',
    ()=>client.query(`
      UPDATE public.booking_idempotency
      SET stato='in_elaborazione'
      WHERE cliente_id=$1
        AND idempotency_key=$2
    `,[userId,key]),
    '55000'
  );

  await client.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli differiti verificati');

  assert.equal(passed,23);

  console.log('RISULTATO '+passed+'/23 PASS');

} catch(error) {
  console.error('FAIL:',error);
  process.exitCode=1;

} finally {
  await client.query('ROLLBACK');
  console.log('ROLLBACK ESEGUITO');
  await client.end();
}
