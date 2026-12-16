import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeoGateway, GeoProviderError } from './geo-gateway.service.js';
test('fallback, apertura e recupero', async () => {
  let t = 0,
    calls = 0,
    failed = true;
  const gateway = createGeoGateway({
    enabled: true,
    threshold: 1,
    cooldownMs: 100,
    now: () => t,
    authorizeFallback: async () => true,
    google: {
      route: async () => {
        calls++;
        if (failed) throw new GeoProviderError('QUOTA', { recoverable: true });
        return 1;
      },
    },
    geoapify: { route: async () => 2 },
  });
  assert.equal((await gateway.execute('route', {})).provider, 'geoapify');
  assert.equal((await gateway.execute('route', {})).provider, 'geoapify');
  assert.equal(calls, 1);
  t = 101;
  failed = false;
  assert.equal((await gateway.execute('route', {})).provider, 'google');
  assert.equal(calls, 2);
});
test('budget fail closed', async () => {
  const g = createGeoGateway({
    enabled: true,
    google: {
      route: async () => {
        throw new GeoProviderError('QUOTA', { recoverable: true });
      },
    },
    geoapify: { route: async () => 2 },
  });
  await assert.rejects(g.execute('route', {}), {
    code: 'GEO_FALLBACK_BUDGET_DENIED',
  });
});
test('fallback disabilitato', async () => {
  const g = createGeoGateway({ google: { route: async () => 1 } });
  assert.equal((await g.execute('route', {})).provider, 'google');
});
test('errore non recuperabile', async () => {
  const g = createGeoGateway({
    enabled: true,
    google: {
      route: async () => {
        throw new GeoProviderError('INVALID');
      },
    },
  });
  await assert.rejects(g.execute('route', {}), { code: 'INVALID' });
});
