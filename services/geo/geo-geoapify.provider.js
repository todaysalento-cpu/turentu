import { geoapifyApiFetch } from '../google-api/google-api-guard.service.js';
import { GeoProviderError } from './geo-gateway.service.js';
export function createGeoapifyProvider({
  apiKey = process.env.GEOAPIFY_API_KEY,
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000,
  guardFetch = geoapifyApiFetch,
  source = 'geoapify-provider',
} = {}) {
  const invalid = () => new GeoProviderError('GEO_INVALID_INPUT');
  const coord = (p) => {
    const lat = p?.lat,
      lon = p?.lon ?? p?.lng;
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    )
      throw invalid();
    return { lat, lon };
  };
  const query = (x) => {
    if (typeof x?.text !== 'string' || !x.text.trim() || x.text.length > 500)
      throw invalid();
    return x.text.trim();
  };
  async function request(path, params, signal) {
    if (!apiKey) throw new GeoProviderError('GEOAPIFY_KEY_MISSING');
    signal?.throwIfAborted();
    const url = new URL('https://api.geoapify.com/' + path);
    for (const [k, v] of Object.entries(params))
      url.searchParams.set(k, String(v));
    url.searchParams.set('apiKey', apiKey);
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const r = await guardFetch(source, fetchImpl, url, {
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!r.ok)
        throw new GeoProviderError('GEOAPIFY_HTTP_' + r.status, {
          recoverable: r.status === 429 || r.status >= 500,
        });
      return await r.json();
    } catch (e) {
      signal?.throwIfAborted();
      if (e instanceof GeoProviderError) throw e;
      throw new GeoProviderError(
        timeout.aborted ? 'GEOAPIFY_TIMEOUT' : 'GEOAPIFY_RESPONSE_ERROR',
        { recoverable: true },
      );
    }
  }
  function places(data) {
    if (!Array.isArray(data?.results))
      throw new GeoProviderError('GEOAPIFY_INVALID_RESPONSE');
    return data.results
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
      .map((p) => ({
        provider: 'geoapify',
        placeId: p.place_id ?? null,
        lat: p.lat,
        lon: p.lon,
        formatted: p.formatted ?? null,
        city: p.city ?? null,
        resultType: p.result_type ?? null,
        confidence: p.rank?.confidence ?? null,
      }));
  }
  return {
    async autocomplete(input, { signal } = {}) {
      return places(
        await request(
          'v1/geocode/autocomplete',
          {
            text: query(input),
            format: 'json',
            lang: 'it',
            filter: 'countrycode:it',
            limit: 5,
          },
          signal,
        ),
      );
    },
    async geocode(input, { signal } = {}) {
      return places(
        await request(
          'v1/geocode/search',
          {
            text: query(input),
            format: 'json',
            lang: 'it',
            filter: 'countrycode:it',
            limit: 5,
          },
          signal,
        ),
      );
    },
    async reverse(input, { signal } = {}) {
      return places(
        await request(
          'v1/geocode/reverse',
          { ...coord(input), format: 'json', lang: 'it' },
          signal,
        ),
      );
    },
    async route(input, { signal } = {}) {
      const a = coord(input?.origin),
        b = coord(input?.destination);
      const data = await request(
        'v1/routing',
        {
          waypoints: `${a.lat},${a.lon}|${b.lat},${b.lon}`,
          mode: 'drive',
          units: 'metric',
        },
        signal,
      );
      const f = data?.features?.[0],
        p = f?.properties;
      if (
        !Number.isFinite(p?.distance) ||
        p.distance < 0 ||
        !Number.isFinite(p?.time) ||
        p.time < 0 ||
        !['LineString', 'MultiLineString'].includes(f?.geometry?.type)
      )
        throw new GeoProviderError('GEOAPIFY_INVALID_ROUTE');
      return {
        provider: 'geoapify',
        distanceMeters: p.distance,
        durationSeconds: p.time,
        geometry: f.geometry,
      };
    },
  };
}
