
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  inspectAccountFinancialStatus
} from '../services/payments/account-financial-guard.service.js';

import {
  reserveWallet
} from '../services/payments/wallet-reservation.service.js';

import {
  releaseWallet
} from '../services/payments/wallet-capture.service.js';

import {
  authorizeArWalletTx
} from '../services/payments/ar-wallet-payment.service.js';

const u = new URL(process.env.DATABASE_URL);

assert.equal(u.hostname, '127.0.0.1');
assert.equal(u.pathname, '/turentu_wallet_concurrency_test');

const c = new pg.Client({
  connectionString: u.toString(),
  ssl: false
});

let passed = 0;

function pass(label) {
  passed++;
  console.log('PASS ' + passed + ' - ' + label);
}

await c.connect();

try {
  const identity = (await c.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `)).rows[0];

  assert.equal(identity.db, 'turentu_wallet_concurrency_test');
  assert.equal(identity.host, '127.0.0.1');

  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  await c.query('SET LOCAL lock_timeout=5000');
  await c.query('SET LOCAL statement_timeout=15000');
  await c.query('SET CONSTRAINTS ALL DEFERRED');

  const user = async () => Number((await c.query(`
    INSERT INTO public.utente
      (nome,email,tipo,password,ambiente_operativo)
    VALUES ($1,$2,$3,$4,$5)
    RETURNING id
  `, [
    'ACCOUNT FINANCIAL TEST',
    randomUUID() + '@example.invalid',
    'cliente',
    'test-disabled',
    'test'
  ])).rows[0].id);

  const inspect = id =>
    inspectAccountFinancialStatus(c, id);

  const credit = (id, amount) => c.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id,importo,tipo,riferimento_id)
    VALUES ($1,$2,$3,$4)
  `, [
    id,
    amount,
    'RICARICA_WALLET',
    'pi_test_' + randomUUID()
  ]);

  const a = await user();
  const b = await user();
  const d = await user();

  // Riserva rilasciata.

  await credit(a, '100.00');

  const reservation = await reserveWallet(c, {
    userId: a,
    service: 'account_guard_extended_test',
    referenceId: randomUUID(),
    amountCents: 4000
  });

  let r = await inspect(a);

  assert.equal(r.reservationsOpen, 1);
  pass('Riserva attiva rilevata');

  await releaseWallet(c, {
    userId: a,
    reservationId: reservation.reservation.id
  });

  r = await inspect(a);

  assert.equal(r.reservationsOpen, 0);
  pass('Riserva rilasciata non conteggiata');

  assert.equal(r.wallet.reservedCents, 0);
  pass('Saldo riservato azzerato');

  assert.equal(r.wallet.availableCents, 10000);
  pass('Disponibilita Wallet ripristinata');

  assert.deepEqual(r.blockers, [
    'WALLET_BALANCE_NOT_ZERO'
  ]);
  pass('Saldo residuo ancora protetto');

  // Riconciliazione Stripe attribuibile.

  const pi = 'pi_account_guard_' + randomUUID();

  await c.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id,importo,tipo,riferimento_id)
    VALUES ($1,50,'RICARICA_WALLET',$2)
  `, [b, pi]);

  await c.query(`
    INSERT INTO public.stripe_reconciliation_anomalies
      (payment_intent_id,anomaly_code,payment_type,
       amount_received_cents,currency,status)
    VALUES ($1,$2,$3,5000,'eur','pending')
  `, [pi, 'TEST_ACCOUNT_ANOMALY', 'RICARICA_WALLET']);

  r = await inspect(b);

  assert.equal(r.anomaliesOpen, 1);
  pass('Anomalia Stripe attribuita al cliente');

  assert.ok(r.blockers.includes(
    'STRIPE_RECONCILIATION_OPEN'
  ));
  pass('Riconciliazione pendente blocca account');

  r = await inspect(d);

  assert.equal(r.anomaliesOpen, 0);
  pass('Anomalia non attribuita ad altri utenti');

  await c.query(`
    UPDATE public.stripe_reconciliation_anomalies
    SET status='reviewing'
    WHERE payment_intent_id=$1
  `, [pi]);

  r = await inspect(b);

  assert.equal(r.anomaliesOpen, 1);
  pass('Anomalia in revisione ancora aperta');

  await c.query(`
    UPDATE public.stripe_reconciliation_anomalies
    SET status='resolved',
        resolved_at=NOW(),
        resolution_note='TEST ONLY'
    WHERE payment_intent_id=$1
  `, [pi]);

  r = await inspect(b);

  assert.equal(r.anomaliesOpen, 0);
  pass('Anomalia risolta non conteggiata');

  assert.ok(!r.blockers.includes(
    'STRIPE_RECONCILIATION_OPEN'
  ));
  pass('Blocco riconciliazione rimosso');

  // Account inesistente.

  const missing = (await c.query(`
    SELECT n
    FROM generate_series(1,10000) AS n
    WHERE NOT EXISTS (
      SELECT 1 FROM public.utente WHERE id=n
    )
    LIMIT 1
  `)).rows[0];

  assert.ok(missing);

  await assert.rejects(
    () => inspect(Number(missing.n)),
    /ACCOUNT_NOT_FOUND/
  );
  pass('Account inesistente respinto');

  // Account eliminato.

  await c.query(`
    UPDATE public.utente
    SET eliminato_il=NOW()
    WHERE id=$1
  `, [d]);

  await assert.rejects(
    () => inspect(d),
    /ACCOUNT_ALREADY_DELETED/
  );
  pass('Account eliminato respinto');

  // Integrita finanziaria finale.

  r = await inspect(a);

  assert.equal(r.wallet.balanceCents, 10000);
  pass('Saldo contabile preservato');

  assert.equal(Number((await c.query(`
    SELECT count(*) AS n
    FROM public.transazioni_wallet
    WHERE utente_id=$1
  `, [a])).rows[0].n), 1);

  pass('Nessun movimento contabile aggiuntivo');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');
  pass('Vincoli differiti verificati');

} finally {
  try {
    await c.query('ROLLBACK');
    console.log('ROLLBACK ESEGUITO');
  } finally {
    await c.end();
  }
}

assert.equal(passed, 16);
console.log('RISULTATO ' + passed + '/16 PASS');
