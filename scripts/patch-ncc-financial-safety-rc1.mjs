import fs from 'node:fs';
import assert from 'node:assert/strict';

const original = 'tests/test_ncc_stripe_recupero.mjs';
const target = 'tests/production-corsa-financial-safety-rc1.test.mjs';

assert.ok(!fs.existsSync(target));

let s = fs.readFileSync(original, 'utf8');

function replace(from, to) {
  assert.equal(s.split(from).length, 2, from);
  s = s.replace(from, to);
}

replace(
  "if (q === 'begin')",
  "if (q === 'begin isolation level read committed')"
);

replace(
  "if (q === 'commit') { state.commits++; state.snapshot = null; return { rows: [] }; }",
  `if (q === 'commit') {
      if (state.commitError) {
        throw Error('COMMIT_CONNECTION_LOST');
      }

      if (state.commitRejected) {
        state.db = state.snapshot;
        state.snapshot = null;
        return { command: 'ROLLBACK', rows: [] };
      }

      state.commits++;
      state.snapshot = null;

      return { command: 'COMMIT', rows: [] };
    }`
);

replace(
  "if (q === 'rollback') { state.rollbacks++; state.db = state.snapshot; state.snapshot = null; return { rows: [] }; }",
  `if (q === 'rollback') {
      state.rollbacks++;

      if (state.rollbackError) {
        throw Error('ROLLBACK_CONNECTION_LOST');
      }

      if (state.snapshot) state.db = state.snapshot;
      state.snapshot = null;

      return { command: 'ROLLBACK', rows: [] };
    }`
);

replace(
  'and "stato" = $3 returning *',
  'and "stato" = any($3::text[]) returning *'
);

replace(
  'state.db.corsa.stato !== expected',
  '!expected.includes(state.db.corsa.stato)'
);

replace(
  '    throw Error(\'SQL non simulato:',
  `    if (q.includes('from public.richieste_pop_bus')) {
      return { rows: [], rowCount: 0 };
    }

    if (q.includes('select v.driver_id as operatore_id')) {
      return { rows: [{ operatore_id: 999 }] };
    }

    throw Error('SQL non simulato:`
);

replace(
  '}, release() {}',
  '}, release(discard) { state.discarded = discard === true; }'
);

replace(
  'const removeCorsa = async () => {};',
  `const removeCorsa = async () => {
    state.cacheCalls++;

    if (state.cacheError) {
      throw Error('REDIS_SIMULATED_ERROR');
    }
  };

  const lockCommercialVehicle = async () => ({
    allowed: !state.commercialDenied
  });

  const contabilizzaPagamento = async (client, id) => {
    const p = state.db.pagamenti.find(
      x => x.id === Number(id)
    );

    assert.ok(p);
    assert.equal(p.stato, 'pagato');

    const cents = Math.round(p.importo * 100);
    p.commissione = Math.round(cents * 0.15);
    p.competenza = cents - p.commissione;
  };

  const inspectPrivateWalletSettlementTx = async () => {
    throw Error('WALLET_NON_PREVISTO_IN_QUESTO_TEST');
  };`
);

const oldDeps =
  'pool,stripe,CacheManager,removeCorsa,getTariffe,calcolaPrezzo';

const newDeps = oldDeps +
  ',lockCommercialVehicle,contabilizzaPagamento' +
  ',inspectPrivateWalletSettlementTx';

assert.equal(s.split(oldDeps).length, 2);
s = s.replace(oldDeps, newDeps);

replace(
  '{ pool, stripe, CacheManager, removeCorsa, getTariffe, calcolaPrezzo };',
  `{ pool, stripe, CacheManager, removeCorsa,
     getTariffe, calcolaPrezzo, lockCommercialVehicle,
     contabilizzaPagamento,
     inspectPrivateWalletSettlementTx };`
);

replace(
  'state.calls = []; state.queries = [];',
  `state.commitError = false;
   state.commitRejected = false;
   state.rollbackError = false;
   state.cacheError = false;
   state.commercialDenied = false;
   state.discarded = false;
   state.cacheCalls = 0;
   state.snapshot = null;
   state.calls = []; state.queries = [];`
);

const extra = `
reset();
state.db.corsa.stato = 'accettata';
state.commitError = true;

await check('COMMIT incerto: riconciliazione e scarto', async () => {
  await assert.rejects(
    toggleCorsa(991001, 'start', 9),
    e => e.status === 503 &&
      e.code === 'TRANSACTION_COMMIT_REQUIRES_RECONCILIATION'
  );
  assert.equal(state.discarded, true);
  assert.equal(state.cacheCalls, 0);
});

reset();
state.db.corsa.stato = 'accettata';
state.commitRejected = true;

await check('COMMIT restituisce ROLLBACK: nessun falso successo', async () => {
  await assert.rejects(
    toggleCorsa(991001, 'start', 9),
    e => e.status === 503
  );
  assert.equal(state.db.corsa.stato, 'accettata');
  assert.equal(state.discarded, true);
  assert.equal(state.cacheCalls, 0);
});

reset();
state.rollbackError = true;

await check('Rollback fallito: connessione scartata', async () => {
  await assert.rejects(
    toggleCorsa(991001, 'start', 9),
    /Transizione non consentita/
  );
  assert.equal(state.discarded, true);
  assert.equal(state.commits, 0);
});

reset();
state.db.corsa.stato = 'accettata';
state.cacheError = true;

await check('Redis fallito dopo COMMIT: successo preservato', async () => {
  const result = await toggleCorsa(991001, 'start', 9);
  assert.equal(result.stato, 'in_corso');
  assert.equal(state.commits, 1);
  assert.equal(state.rollbacks, 0);
});

reset();
state.db.corsa.stato = 'accettata';
state.commercialDenied = true;

await check('Veicolo non commerciale: avvio bloccato', async () => {
  await assert.rejects(
    toggleCorsa(991001, 'start', 9),
    e => e.code === 'COMMERCIAL_RIDE_START_DENIED'
  );
  assert.equal(state.db.corsa.stato, 'accettata');
  assert.equal(state.commits, 0);
  assert.equal(state.calls.length, 0);
});

reset();

await check('Conducente non autorizzato: nessuna cattura', async () => {
  await assert.rejects(
    toggleCorsa(991001, 'end', 99),
    e => e.status === 403
  );
  assert.equal(state.calls.length, 0);
  assert.equal(state.db.corsa.stato, 'in_corso');
});

reset();

await check('Contabilizzazione simulata: quadratura al centesimo', async () => {
  await toggleCorsa(991001, 'end', 9);

  for (const p of state.db.pagamenti) {
    assert.equal(
      p.commissione + p.competenza,
      Math.round(p.importo * 100)
    );
  }
});

`;

const end = s.indexOf('console.log(`\\nRISULTATO:');

assert.ok(end >= 0);

s = s.slice(0, end) + extra + s.slice(end);

fs.writeFileSync(target, s);

console.log('NCC FINANCIAL SAFETY RC1 GENERATO');
console.log(target);
console.log('TEST ORIGINALE PRESERVATO');
console.log('DATABASE NON MODIFICATO');
