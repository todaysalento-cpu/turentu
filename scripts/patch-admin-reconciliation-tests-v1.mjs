import fs from 'node:fs';
import assert from 'node:assert/strict';

const file = 'tests/backend-hardening.test.mjs';
const original = fs.readFileSync(file, 'utf8');

let s = original.split('\r\n').join('\n');

assert.ok(!s.includes('RC1 admin: corsa non completata'));

function replace(from, to) {
  assert.equal(s.split(from).length, 2, from);
  s = s.replace(from, to);
}

replace(
  'async function paymentsFixture({ rows, intent, failedCommit = false } = {})',
  `async function paymentsFixture({
    rows,
    intent,
    failedCommit = false,
    rejectedCommit = false,
    rideState = 'completata',
    failedRollback = false
  } = {})`
);

replace(
  '  let released = false;',
  '  let released = false, discarded = false;'
);

replace(
  "if (sql.includes('FROM public.corse')) return { rows: [{ id: 4 }] };",
  "if (sql.includes('FROM public.corse')) return { rows: [{ id: 4, stato: rideState }] };"
);

replace(
  "      if (sql === 'COMMIT' && failedCommit) throw new Error('commit failed');",
  `      if (sql === 'COMMIT' && failedCommit) {
        throw new Error('commit failed');
      }

      if (sql === 'COMMIT') {
        return {
          command: rejectedCommit ? 'ROLLBACK' : 'COMMIT',
          rows: []
        };
      }

      if (sql === 'ROLLBACK' && failedRollback) {
        throw new Error('rollback failed');
      }`
);

replace(
  '    release() { released = true; },',
  '    release(discard) { released = true; discarded = discard === true; },'
);

replace(
  '    released: () => released,',
  `    released: () => released,
    discarded: () => discarded,`
);

s = s.replaceAll(
  "status: 'succeeded', currency: 'eur', amount_received:",
  "status: 'succeeded', currency: 'eur', capture_method: 'manual', amount_received:"
);

replace(
  'await assert.rejects(f.run(), /commit failed/);',
  `await assert.rejects(
    f.run(),
    error => error.status === 503 &&
      error.code === 'TRANSACTION_COMMIT_REQUIRES_RECONCILIATION'
  );
  assert.equal(f.discarded(), true);`
);

s += `

test('RC1 admin: corsa non completata bloccata', async () => {
  const f = await paymentsFixture({
    rideState: 'in_corso'
  });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assert.equal(f.calls.length, 0);
  assert.equal(f.accounting.length, 0);
});

test('RC1 admin: cattura automatica bloccata', async () => {
  const base = await paymentsFixture();

  const f = await paymentsFixture({
    intent: {
      ...base.confirmed,
      capture_method: 'automatic'
    }
  });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assert.equal(f.accounting.length, 0);
});

test('RC1 admin: COMMIT rifiutato non restituisce successo', async () => {
  const f = await paymentsFixture({
    rejectedCommit: true
  });

  await assert.rejects(
    f.run(),
    error => error.status === 503
  );

  assert.equal(f.discarded(), true);
});

test('RC1 admin: rollback fallito scarta connessione', async () => {
  const f = await paymentsFixture({
    rideState: 'in_corso',
    failedRollback: true
  });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assert.equal(f.discarded(), true);
});

test('RC1 admin: pagamento A/R escluso', async () => {
  const base = await paymentsFixture();

  const f = await paymentsFixture({
    rows: [{
      ...base.payment,
      ar_group_id: 123
    }]
  });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assert.equal(f.calls.length, 0);
});
`;

fs.writeFileSync(file + '.bak-admin-safety-v1', original);
fs.writeFileSync(file, s);

console.log('ADMIN RECONCILIATION TEST RC1 AGGIORNATI');
console.log('BACKUP CREATO');
console.log('DATABASE NON MODIFICATO');
