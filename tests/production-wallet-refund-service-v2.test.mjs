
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

assert.equal(url.hostname, '127.0.0.1');

url.pathname = '/turentu_wallet_concurrency_test';

const c = new pg.Client({
  connectionString: url.toString(),
  ssl: false
});

let passed = 0;
let transaction = false;

function pass(name) {
  console.log('PASS ' + (++passed) + ' - ' + name);
}

async function reject(operation, code) {
  await c.query('SAVEPOINT refund_test');

  let error;

  try {
    await operation();
  } catch (e) {
    error = e;
  } finally {
    await c.query('ROLLBACK TO SAVEPOINT refund_test');
    await c.query('RELEASE SAVEPOINT refund_test');
  }

  assert.ok(error, 'Operazione non bloccata');
  assert.equal(error.code, code);
}

async function createUser() {
  const result = await c.query(`
    INSERT INTO public.utente
      (nome,email,tipo,password,ambiente_operativo)
    VALUES ($1,$2,'cliente','test-disabled','test')
    RETURNING id
  `, [
    'WALLET REFUND SERVICE TEST',
    randomUUID() + '@example.invalid'
  ]);

  return Number(result.rows[0].id);
}

async function movement(user, type, amount, ref) {
  return c.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id,tipo,importo,riferimento_id)
    VALUES ($1,$2,$3,$4)
    RETURNING id
  `, [user,type,amount,ref]);
}

async function balance(user) {
  return (await getWalletBalance(c,user)).balanceCents;
}

async function fixture(user, options = {}) {
  const ref = randomUUID();

  const {
    expired = true,
    state = 'pending',
    price = '35.00',
    debit = '-35.00',
    debitOwner = user,
    createDebit = true,
    type = 'privata',
    invalidReference = false
  } = options;

  if (createDebit) {
    await movement(
      debitOwner,
      'pagamento_corsa',
      debit,
      ref
    );
  }

  const result = await c.query(`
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
      NOW() + INTERVAL '1 day',
      INTERVAL '30 minutes',
      1,$2,
      NOW() + $3::interval,
      $4,$5,$6,$7
    )
    RETURNING id
  `, [
    user,
    type,
    expired ? '-1 minute' : '15 minutes',
    state,
    price,
    ref,
    invalidReference
      ? 'wallet_' + randomUUID()
      : 'wallet_' + ref
  ]);

  return {
    id: result.rows[0].id,
    ref
  };
}

async function refundCount(ref) {
  return Number((await c.query(`
    SELECT count(*) AS total
    FROM public.transazioni_wallet
    WHERE tipo = 'RIMBORSO_CORSA'
      AND riferimento_id = $1
  `, [ref])).rows[0].total);
}

try {
  await c.connect();

  const db = (await c.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `)).rows[0];

  assert.equal(db.db,'turentu_wallet_concurrency_test');
  assert.equal(db.host,'127.0.0.1');

  pass('Database locale verificato');

  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  transaction = true;

  const vehicle = await c.query(`
    SELECT id
    FROM public.veicolo
    WHERE id = 6
      AND ambiente_operativo = 'test'
      AND abilitato_commercialmente IS FALSE
  `);

  assert.equal(vehicle.rowCount,1);

  pass('Veicolo esclusivamente di test');

  const user = await createUser();
  const other = await createUser();

  await movement(user,'RICARICA_WALLET','1000.00',randomUUID());
  await movement(other,'RICARICA_WALLET','100.00',randomUUID());

  assert.equal(await balance(user),100000);

  pass('Credito iniziale verificato');

  const expired = await fixture(user);

  assert.equal(await balance(user),96500);

  pass('Addebito prenotazione verificato');

  const first = await refundPrivatePendingWalletTx(
    c,expired.id,'expired'
  );

  assert.equal(first.success,true);
  assert.equal(first.alreadyRefunded,false);
  assert.equal(await balance(user),100000);

  pass('Rimborso automatico richiesta scaduta');

  const state = (await c.query(`
    SELECT stato FROM public.pending WHERE id=$1
  `,[expired.id])).rows[0].stato;

  assert.equal(state,'rifiutata');

  pass('Richiesta conservata nello storico');

  const replay = await refundPrivatePendingWalletTx(
    c,expired.id,'expired'
  );

  assert.equal(replay.alreadyRefunded,true);
  assert.equal(String(replay.refundId),String(first.refundId));
  assert.equal(await balance(user),100000);
  assert.equal(await refundCount(expired.ref),1);

  pass('Rimborso ripetuto idempotente');

  const rejected = await fixture(user,{expired:false});

  const second = await refundPrivatePendingWalletTx(
    c,rejected.id,'rejected'
  );

  assert.equal(second.success,true);
  assert.equal(await balance(user),100000);

  pass('Rimborso richiesta rifiutata');

  const active = await fixture(user,{expired:false});

  await reject(
    ()=>refundPrivatePendingWalletTx(c,active.id,'expired'),
    'WALLET_REFUND_NOT_EXPIRED'
  );

  assert.equal(await refundCount(active.ref),0);

  pass('Scadenza anticipata bloccata');

  const accepted = await fixture(user,{state:'accettata'});

  await reject(
    ()=>refundPrivatePendingWalletTx(c,accepted.id,'rejected'),
    'WALLET_REFUND_STATE_CONFLICT'
  );

  pass('Richiesta accettata protetta');

  const missing = await fixture(user,{createDebit:false});

  await reject(
    ()=>refundPrivatePendingWalletTx(c,missing.id,'expired'),
    'WALLET_REFUND_DEBIT_NOT_FOUND'
  );

  pass('Addebito originale mancante bloccato');

  const mismatch = await fixture(user,{price:'36.00'});

  await reject(
    ()=>refundPrivatePendingWalletTx(c,mismatch.id,'expired'),
    'WALLET_REFUND_AMOUNT_CONFLICT'
  );

  pass('Importo non coerente bloccato');

  const wrongOwner = await fixture(user,{debitOwner:other});

  await reject(
    ()=>refundPrivatePendingWalletTx(c,wrongOwner.id,'expired'),
    'WALLET_REFUND_OWNER_CONFLICT'
  );

  pass('Proprietario non coerente bloccato');

  const shared = await fixture(user,{type:'condivisa'});

  await reject(
    ()=>refundPrivatePendingWalletTx(c,shared.id,'expired'),
    'WALLET_REFUND_UNSUPPORTED_BOOKING'
  );

  pass('Tipologia non supportata bloccata');

  const invalidRef = await fixture(user,{
    invalidReference:true
  });

  await reject(
    ()=>refundPrivatePendingWalletTx(c,invalidRef.id,'expired'),
    'WALLET_REFUND_REFERENCE_CONFLICT'
  );

  pass('Riferimento finanziario alterato bloccato');

  await reject(
    ()=>refundPrivatePendingWalletTx(c,active.id,'manual'),
    'WALLET_REFUND_INVALID_REASON'
  );

  pass('Causale non autorizzata bloccata');

  const paid = await fixture(user);

  await c.query(`
    INSERT INTO public.pagamenti (
      importo,currency,stato,tipo_corsa,
      stripe_payment_intent
    )
    VALUES (35,'eur','pendente','privata',$1)
  `,['wallet_'+paid.ref]);

  await reject(
    ()=>refundPrivatePendingWalletTx(c,paid.id,'expired'),
    'WALLET_REFUND_PAYMENT_ALREADY_EXISTS'
  );

  pass('Pagamento operativo esistente protetto');

  const ar = await fixture(user);

  await c.query(`
    UPDATE public.pending
    SET ar_vincolata=true,
        ar_group_id=$2,
        ar_tratta='andata'
    WHERE id=$1
  `,[ar.id,randomUUID()]);

  await reject(
    ()=>refundPrivatePendingWalletTx(c,ar.id,'expired'),
    'WALLET_REFUND_UNSUPPORTED_BOOKING'
  );

  pass('Richiesta A/R protetta');

  const rollbackCase = await fixture(user);
  const before = await balance(user);

  await c.query('SAVEPOINT refund_rollback');

  await refundPrivatePendingWalletTx(
    c,rollbackCase.id,'expired'
  );

  assert.equal(await balance(user),before+3500);

  await c.query('ROLLBACK TO SAVEPOINT refund_rollback');
  await c.query('RELEASE SAVEPOINT refund_rollback');

  assert.equal(await balance(user),before);
  assert.equal(await refundCount(rollbackCase.ref),0);

  assert.equal((await c.query(`
    SELECT stato FROM public.pending WHERE id=$1
  `,[rollbackCase.id])).rows[0].stato,'pending');

  pass('Rollback ripristina saldo e stato');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli PostgreSQL verificati');

  assert.equal(passed,20);

  console.log('RISULTATO '+passed+'/20 PASS');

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
