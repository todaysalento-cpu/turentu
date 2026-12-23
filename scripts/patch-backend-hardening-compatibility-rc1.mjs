import fs from 'node:fs';
import assert from 'node:assert/strict';

const file = 'tests/backend-hardening.test.mjs';
const original = fs.readFileSync(file, 'utf8');

let s = original.split('\r\n').join('\n');

assert.ok(!s.includes('BACKEND_HARDENING_COMPATIBILITY_RC1'));

function replace(from, to) {
  assert.equal(s.split(from).length, 2, from);
  s = s.replace(from, to);
}

// BACKEND_HARDENING_COMPATIBILITY_RC1
// Autenticazione asincrona e account attivi.

replace(
  "    jsonwebtoken: { default: jwt }, '../config/security.js': { JWT_SECRET: secret },",
  `    jsonwebtoken: { default: jwt },
    '../config/security.js': { JWT_SECRET: secret },
    './account-exists.js': {
      accountExists: async id => Number(id) === 1
    },`
);

replace(
  '  function authorize(token) {',
  '  async function authorize(token) {'
);

replace(
  '    guards[0](req, res, () => guards[1](req, res, () => calls++));',
  '    await guards[0](req, res, () => guards[1](req, res, () => calls++));'
);

s = s.replaceAll(
  'assert.deepEqual(authorize(',
  'assert.deepEqual(await authorize('
);

replace(
  "  for (const role of ['admin', 'Admin']) {",
  `  assert.deepEqual(
    await authorize(jwt.sign({ id: 2, role: 'admin' }, secret)),
    { status: 401, calls: 0 }
  );

  for (const role of ['admin', 'Admin']) {`
);

// Simulazione Commercial Guard.
// I vecchi test mantengono le fixture commerciali.
// I nuovi test utilizzano una whitelist esplicita.

replace(
  'async function cacheFixture() {',
  `async function cacheFixture() {
  // BACKEND_HARDENING_COMPATIBILITY_RC1`
);

replace(
  '  const keys = new Map(), sets = new Map();',
  `  state.commercialIds = null;
  const keys = new Map(), sets = new Map();`
);

replace(
  "    '../../db/db.js': { pool }, ngeohash: { default: ngeohash },",
  `    '../production-guard/production-guard.repository.js': {
      getCommercialVehicleIds: async client => {
        assert.equal(typeof client.query, 'function');

        if (state.commercialIds !== null) {
          return new Set(state.commercialIds);
        }

        return new Set([
          ...state.veicoli.map(v => Number(v.id)),
          ...state.disponibilita.map(d => Number(d.veicolo_id)),
          ...state.corse.map(c => Number(c.veicolo_id))
        ]);
      }
    },
    '../../db/db.js': { pool }, ngeohash: { default: ngeohash },`
);

// Nuovi test isolamento commerciale.

s += `

test('RC1 cache: veicoli non commerciali esclusi', async () => {
  const { state, cache, keys } = await cacheFixture();

  state.commercialIds = [1];
  state.veicoli = [{ id: 1 }, { id: 2 }];
  state.disponibilita = [
    availability(1),
    availability(2)
  ];

  await cache.loadCachesUltra(true);

  assert.equal(cache.CacheStore.veicoliCache.has(1), true);
  assert.equal(cache.CacheStore.veicoliCache.has(2), false);

  assert.equal(
    cache.CacheStore.veicoloToDisponibilita.has(1),
    true
  );

  assert.equal(
    cache.CacheStore.veicoloToDisponibilita.has(2),
    false
  );

  assert.equal(keys.has('slot:hashes:1'), true);
  assert.equal(keys.has('slot:hashes:2'), false);
});

test('RC1 cache: revoca commerciale rimuove veicolo e indici', async () => {
  const { state, cache, keys, sets } = await cacheFixture();

  state.commercialIds = [1, 2];
  state.veicoli = [{ id: 1 }, { id: 2 }];
  state.disponibilita = [
    availability(1),
    availability(2)
  ];

  await cache.loadCachesUltra(true);

  assert.equal(cache.CacheStore.veicoliCache.has(2), true);
  assert.equal(keys.has('slot:hashes:2'), true);

  state.commercialIds = [1];

  await cache.loadCachesUltra(true);

  assert.equal(cache.CacheStore.veicoliCache.has(2), false);
  assert.equal(
    cache.CacheStore.veicoloToDisponibilita.has(2),
    false
  );
  assert.equal(cache.CacheStore.disponibilitaCache.has(2), false);
  assert.equal(keys.has('slot:hashes:2'), false);

  for (const [key, members] of sets) {
    if (key.startsWith('slot:in_area:')) {
      assert.equal(members.has('2'), false);
    }
  }

  assert.equal(cache.CacheStore.veicoliCache.has(1), true);
});

test('RC1 cache: corse e tratte non commerciali escluse', async () => {
  const { state, cache } = await cacheFixture();

  state.commercialIds = [1];
  state.veicoli = [{ id: 1 }, { id: 2 }];

  state.corse = [
    { id: 101, veicolo_id: 1 },
    { id: 102, veicolo_id: 2 }
  ];

  state.tratte = [
    { id: 201, corsa_id: 101, direzione: 'andata' },
    { id: 202, corsa_id: 102, direzione: 'andata' }
  ];

  await cache.loadCachesUltra(true);

  assert.equal(cache.CacheStore.corseCache.has(101), true);
  assert.equal(cache.CacheStore.corseCache.has(102), false);

  assert.equal(cache.CacheStore.tratteCache.has(201), true);
  assert.equal(cache.CacheStore.tratteCache.has(202), false);

  assert.equal(cache.CacheStore.tratteByCorsa.has(101), true);
  assert.equal(cache.CacheStore.tratteByCorsa.has(102), false);
});

test('RC1 auth: account eliminato non autenticabile', async () => {
  const secret = 'isolated-admin-test-secret';
  const checked = [];

  const auth = await isolated('middleware/auth.js', {
    jsonwebtoken: { default: jwt },
    '../config/security.js': { JWT_SECRET: secret },
    './account-exists.js': {
      accountExists: async id => {
        checked.push(id);
        return false;
      }
    }
  });

  const req = {
    headers: {
      authorization: 'Bearer ' + jwt.sign(
        { id: 2, role: 'admin' },
        secret
      )
    }
  };

  let status = 200;
  let calls = 0;

  const res = {
    status(code) {
      status = code;
      return this;
    },
    json() {}
  };

  await auth.authMiddleware(req, res, () => calls++);

  assert.equal(status, 401);
  assert.equal(calls, 0);
  assert.equal(req.user, undefined);
  assert.deepEqual(checked, [2]);
});
`;

fs.writeFileSync(file + '.bak-compatibility-rc1', original);
fs.writeFileSync(file, s);

console.log('BACKEND HARDENING COMPATIBILITY RC1 APPLICATA');
console.log('BACKUP CREATO');
console.log('CODICE APPLICATIVO NON MODIFICATO');
console.log('DATABASE NON MODIFICATO');
