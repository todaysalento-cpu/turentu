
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

  // Account senza pendenze.

  let r = await inspect(a);

  assert.equal(r.financialChecksPassed, true);
  pass('Account senza pendenze consentito');

  assert.equal(r.wallet.balanceCents, 0);
  pass('Saldo contabile iniziale zero');

  assert.equal(r.blockers.length, 0);
  pass('Nessun blocco finanziario');

  // Saldo Wallet positivo.

  await credit(b, '500.00');

  r = await inspect(b);

  assert.equal(r.financialChecksPassed, false);
  pass('Account con saldo positivo bloccato');

  assert.equal(r.wallet.balanceCents, 50000);
  pass('Saldo contabile 500 euro');

  assert.ok(r.blockers.includes(
    'WALLET_BALANCE_NOT_ZERO'
  ));
  pass('Motivazione saldo residuo corretta');

  // Riserva Wallet generica.

  const reservation = await reserveWallet(c, {
    userId: b,
    service: 'account_guard_test',
    referenceId: randomUUID(),
    amountCents: 12000
  });

  r = await inspect(b);

  assert.equal(r.wallet.reservedCents, 12000);
  pass('Riserva Wallet 120 euro rilevata');

  assert.equal(r.wallet.availableCents, 38000);
  pass('Saldo disponibile 380 euro');

  assert.equal(r.reservationsOpen, 1);
  pass('Una riserva attiva rilevata');

  assert.ok(r.blockers.includes(
    'WALLET_RESERVATIONS_OPEN'
  ));
  pass('Blocco riserva attiva corretto');

  // Autorizzazione unificata A/R.

  const gid = (await c.query(`
    INSERT INTO public.ar_gruppi
      (
        id, cliente_id,
        stato,
        expires_at,
        andata_tipo,
        ritorno_tipo,
        prezzo_andata_cents,
        prezzo_ritorno_cents
      )
    VALUES ($8,$1,$2,$3,$4,$5,$6,$7)
    RETURNING id
  `, [
    b,
    'preparazione',
    new Date(Date.now() + 86400000),
    'condivisa',
    'condivisa',
    6000, 6000, randomUUID()])).rows[0].id;

  await authorizeArWalletTx(c, {
    userId: b,
    groupId: gid
  });

  r = await inspect(b);

  assert.equal(r.arOpen, 1);
  pass('Pagamento A/R aperto rilevato');

  assert.ok(r.blockers.includes('AR_PAYMENTS_OPEN'));
  pass('Blocco pagamento A/R corretto');

  assert.equal(r.reservationsOpen, 2);
  pass('Due riserve attive rilevate');

  assert.equal(r.wallet.reservedCents, 24000);
  pass('Totale riservato 240 euro');

  assert.equal(r.wallet.availableCents, 26000);
  pass('Saldo disponibile 260 euro');

  // Account indipendente.

  r = await inspect(d);

  assert.equal(r.financialChecksPassed, true);
  pass('Pendenze di altri utenti non interferiscono');

  // Identificativi non validi.

  for (const id of [0, -1, null, '1', 1.5]) {
    await assert.rejects(
      () => inspect(id),
      /INVALID_ACCOUNT_USER/
    );
  }

  pass('Identificativi non validi respinti');

  await assert.rejects(
    () => inspect(2147483648),
    /INVALID_ACCOUNT_USER/
  );

  pass('Identificativo fuori dominio respinto');

  // Ripristino transazione dopo eventuale errore SQL
  // non necessario per gli ID validati in JavaScript,
  // ma il test fuori dominio va isolato prima
  // di proseguire.

} finally {
  try {
    await c.query('ROLLBACK');
    console.log('ROLLBACK ESEGUITO');
  } finally {
    await c.end();
  }
}

assert.equal(passed, 18);
console.log('RISULTATO ' + passed + '/18 PASS');
