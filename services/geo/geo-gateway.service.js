export class GeoProviderError extends Error {
  constructor(code, { recoverable = false } = {}) {
    super(code);
    this.code = code;
    this.recoverable = recoverable;
  }
}
export function createGeoGateway({
  google,
  geoapify,
  enabled = false,
  threshold = 3,
  cooldownMs = 300000,
  now = Date.now,
  authorizeFallback,
} = {}) {
  if (
    !Number.isSafeInteger(threshold) ||
    threshold < 1 ||
    !Number.isSafeInteger(cooldownMs) ||
    cooldownMs < 1
  )
    throw new Error('GEO_INVALID_CONFIG');
  const states = new Map();
  return {
    async execute(operation, input, { signal } = {}) {
      signal?.throwIfAborted();
      if (typeof google?.[operation] !== 'function')
        throw new GeoProviderError('GEO_UNSUPPORTED_OPERATION');
      if (!enabled)
        return {
          provider: 'google',
          data: await google[operation](input, { signal }),
        };
      const state = states.get(operation) || {
        failures: 0,
        until: 0,
        probe: false,
      };
      states.set(operation, state);
      if (!state.until || (now() >= state.until && !state.probe)) {
        const probe = !!state.until;
        if (probe) state.probe = true;
        try {
          const data = await google[operation](input, { signal });
          state.failures = 0;
          state.until = 0;
          return { provider: 'google', data };
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof GeoProviderError) || !error.recoverable)
            throw error;
          state.failures++;
          if (probe || state.failures >= threshold)
            state.until = now() + cooldownMs;
        } finally {
          if (probe) state.probe = false;
        }
      }
      signal?.throwIfAborted();
      if (typeof geoapify?.[operation] !== 'function')
        throw new GeoProviderError('GEO_FALLBACK_UNAVAILABLE');
      if (
        typeof authorizeFallback !== 'function' ||
        (await authorizeFallback(operation, input, { signal })) !== true
      )
        throw new GeoProviderError('GEO_FALLBACK_BUDGET_DENIED');
      signal?.throwIfAborted();
      return {
        provider: 'geoapify',
        data: await geoapify[operation](input, { signal }),
      };
    },
    diagnostics() {
      return Object.fromEntries([...states].map(([key, s]) => [key, { ...s }]));
    },
  };
}
