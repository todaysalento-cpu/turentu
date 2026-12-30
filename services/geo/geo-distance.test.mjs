import test from 'node:test';
import assert from 'node:assert/strict';
import { createDistanceGeo } from './geo-distance.service.js';
import { livelloPerKm } from '../search/popbus-livelli.js';
const env = {
  GOOGLE_MAPS_API_KEY: 'fake',
  GEOAPIFY_API_KEY: 'fake2',
  GEO_FALLBACK_ENABLED: 'true',
};
const a = { lat: 39.93, lon: 18.35 },
  b = { lat: 40.34, lon: 18.16 };
const deny = { status: 'REQUEST_DENIED' };
const geo = {
  features: [
    {
      geometry: { type: 'LineString' },
      properties: { distance: 55000, time: 3600 },
    },
  ],
};
function setup(body = deny, quota = true, config = env, alt = geo) {
  const calls = [];
  const run = createDistanceGeo({
    env: config,
    authorize: async () => quota,
    guardFetch: (_source, transport, input, init) => transport(input, init),
    geoGuardFetch: (_source, transport, input, init) => transport(input, init),
    fetchImpl: async (url) => {
      calls.push(url.hostname);
      if (url.hostname === 'maps.googleapis.com' && body instanceof Error)
        throw body;
      return {
        ok: true,
        status: 200,
        json: async () => (url.hostname === 'maps.googleapis.com' ? body : alt),
      };
    },
  });
  return { calls, run };
}
test('Google prioritario', async () => {
  const { calls, run } = setup({
    status: 'OK',
    rows: [
      {
        elements: [
          {
            status: 'OK',
            distance: { value: 25000 },
            duration: { value: 1800 },
          },
        ],
      },
    ],
  });
  assert.equal((await run(a, b)).provider, 'google');
  assert.equal(calls.length, 1);
});
test('Billing negato, Geoapify drive L2 e circuito', async () => {
  const { calls, run } = setup();
  for (let i = 0; i < 4; i++) {
    const r = await run(a, b);
    assert.equal(r.provider, 'geoapify');
    assert.equal(livelloPerKm(r.distanzaKm), 'L2');
    assert.equal(r.durataMs, 3600000);
  }
  assert.equal(calls.length, 7);
});
test('Errore rete', async () =>
  assert.equal(
    (await setup(new Error('offline')).run(a, b)).provider,
    'geoapify',
  ));
test('Nessuna strada non attiva fallback', async () => {
  const { calls, run } = setup({
    status: 'OK',
    rows: [{ elements: [{ status: 'ZERO_RESULTS' }] }],
  });
  assert.equal((await run(a, b)).durataMs, 0);
  assert.equal(calls.length, 1);
});
test('Quota o chiave assente, nessuna proposta', async () => {
  for (const s of [
    setup(deny, false),
    setup(deny, true, { GOOGLE_MAPS_API_KEY: 'fake' }),
  ]) {
    assert.equal((await s.run(a, b)).distanzaKm, 0);
    assert.equal(s.calls.length, 1);
  }
});
test('Coordinate e risposta non valide', async () => {
  const { calls, run } = setup(deny, true, env, {});
  assert.equal((await run({}, b)).durataMs, 0);
  assert.equal(calls.length, 0);
  assert.equal((await run(a, b)).distanzaKm, 0);
});
