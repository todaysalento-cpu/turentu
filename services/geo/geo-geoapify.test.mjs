import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeoapifyProvider } from './geo-geoapify.provider.js';
test('autocomplete normalizzato', async () => {
  const p = createGeoapifyProvider({
    apiKey: 'fake',
    guardFetch: (_source, transport, input, init) => transport(input, init),
    fetchImpl: async (u) => {
      assert.equal(u.pathname, '/v1/geocode/autocomplete');
      return {
        ok: true,
        json: async () => ({
          results: [{ lat: 40, lon: 18, place_id: 'abc' }],
        }),
      };
    },
  });
  assert.equal(
    (await p.autocomplete({ text: 'Lecce' }))[0].provider,
    'geoapify',
  );
});
test('routing ordine coordinate e unita', async () => {
  const p = createGeoapifyProvider({
    apiKey: 'fake',
    guardFetch: (_source, transport, input, init) => transport(input, init),
    fetchImpl: async (u) => {
      assert.equal(u.searchParams.get('waypoints'), '40,18|41,17');
      return {
        ok: true,
        json: async () => ({
          features: [
            {
              properties: { distance: 1000, time: 120 },
              geometry: {
                type: 'LineString',
                coordinates: [
                  [18, 40],
                  [17, 41],
                ],
              },
            },
          ],
        }),
      };
    },
  });
  assert.equal(
    (
      await p.route({
        origin: { lat: 40, lon: 18 },
        destination: { lat: 41, lon: 17 },
      })
    ).durationSeconds,
    120,
  );
});
test('quota e input invalido', async () => {
  const p = createGeoapifyProvider({
    apiKey: 'fake',
    guardFetch: (_source, transport, input, init) => transport(input, init),
    fetchImpl: async () => ({ ok: false, status: 429 }),
  });
  await assert.rejects(p.geocode({ text: 'Lecce' }), {
    code: 'GEOAPIFY_HTTP_429',
  });
  await assert.rejects(p.reverse({ lat: 100, lon: 18 }), {
    code: 'GEO_INVALID_INPUT',
  });
});
