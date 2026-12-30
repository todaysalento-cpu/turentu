import { googleApiFetch } from '../google-api/google-api-guard.service.js';
import { createGeoGateway, GeoProviderError } from './geo-gateway.service.js';
import { createGeoapifyProvider } from './geo-geoapify.provider.js';
import { createGeoBudget } from './geo-budget.service.js';

const valid = (p) =>
  Number.isFinite(p?.lat) &&
  Number.isFinite(p?.lon) &&
  Math.abs(p.lat) <= 90 &&
  Math.abs(p.lon) <= 180 &&
  !!(p.lat || p.lon);
const unavailable = () =>
  new GeoProviderError('GOOGLE_DISTANCE_UNAVAILABLE', { recoverable: true });
const noRoute = () => ({ distanzaKm: 0, durataMs: 0 });
export function createDistanceGeo({
  env = process.env,
  fetchImpl = globalThis.fetch,
  authorize,
  guardFetch = googleApiFetch,
  geoGuardFetch,
} = {}) {
  const enabled =
    env.GEO_FALLBACK_ENABLED === 'true' && !!env.GEOAPIFY_API_KEY?.trim();
  console.info('[GEO] CONFIG', {
    google: Boolean(env.GOOGLE_MAPS_API_KEY?.trim()),
    geoapify: Boolean(env.GEOAPIFY_API_KEY?.trim()),
    fallback: enabled, redis: Boolean(env.REDIS_URL)
  });
  let budget;
  async function reserve(...args) {
    const { redisClient, ensureRedisReady } = await import('../../redis.js');
    try { await ensureRedisReady(); }
    catch (error) {
      console.warn('[GEO] REDIS_NOT_READY');
      throw error;
    }
    try { budget ??= createGeoBudget({
      redisClient,
      dailyLimit: Number(env.GEOAPIFY_DAILY_CREDIT_LIMIT ?? 2500),
      rateLimit: Number(env.GEOAPIFY_REQUESTS_PER_SECOND ?? 4),
      // Bounded wait on the internal per-second limit only; never retry the daily quota.
      routeRateRetries: 2,
      routeRateWaitMs: 1100,
    }); } catch (error) {
      console.warn('[GEO] INVALID_BUDGET_CONFIG');
      throw error;
    }
    return budget.authorizeFallback(...args);
  }
  const google = {
    async route({ origin: a, destination: b }) {
      if (!env.GOOGLE_MAPS_API_KEY) throw unavailable();
      const u = new URL(
        'https://maps.googleapis.com/maps/api/distancematrix/json',
      );
      u.search = new URLSearchParams({
        units: 'metric',
        origins: a.lat + ',' + a.lon,
        destinations: b.lat + ',' + b.lon,
        key: env.GOOGLE_MAPS_API_KEY,
      });
      let res, d;
      try {
        res = await guardFetch('geo-distance', fetchImpl, u, {
          signal: AbortSignal.timeout(6000),
          redirect: 'error',
        });
        if (res.ok) d = await res.json();
      } catch {
        throw unavailable();
      }
      if ([401, 403, 408, 429].includes(res.status) || res.status >= 500)
        throw unavailable();
      if (!res.ok) return null;
      const element = d?.rows?.[0]?.elements?.[0];
      const transient = [
        'REQUEST_DENIED',
        'OVER_QUERY_LIMIT',
        'OVER_DAILY_LIMIT',
        'UNKNOWN_ERROR',
      ];
      const reason = transient.find(x => x === d?.status || x === element?.status);
      if (reason) {
        console.warn('[GEO] GOOGLE_' + reason);
        throw unavailable();
      }
      if (d?.status !== 'OK' || element?.status !== 'OK') return null;
      return {
        distanceMeters: element.distance?.value,
        durationSeconds: element.duration?.value,
      };
    },
  };
  const gateway = createGeoGateway({
    google,
    enabled,
    geoapify: createGeoapifyProvider({
      apiKey: env.GEOAPIFY_API_KEY,
      fetchImpl,
      source: 'geo-distance-fallback',
      guardFetch: geoGuardFetch,
    }),
    authorizeFallback: authorize ?? reserve,
  });
  return async (origin, destination) => {
    if (!valid(origin) || !valid(destination)) return noRoute();
    try {
      const input={origin,destination};
      const { data, provider } = await gateway.execute('route', input);
      if (
        !Number.isFinite(data?.distanceMeters) ||
        data.distanceMeters <= 0 ||
        !Number.isFinite(data.durationSeconds) ||
        data.durationSeconds <= 0
      )
        return noRoute();
      if (provider==='geoapify' && budget) await budget.settleDrive(input,data.distanceMeters);
      return {
        distanzaKm: data.distanceMeters / 1000,
        durataMs: data.durationSeconds * 1000,
        provider,
      };
    } catch (e) {
      const code =
        e instanceof GeoProviderError ? e.code : 'GEO_BUDGET_UNAVAILABLE';
      return { ...noRoute(), code };
    }
  };
}
