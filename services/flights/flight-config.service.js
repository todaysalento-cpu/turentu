function readInteger(env, key, fallback, min, max) {
  const value = Number(env[key] ?? fallback);

  if (
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(`FLIGHT_INVALID_CONFIG_${key}`);
  }

  return value;
}

export function getFlightConfig(env = process.env) {
  const enabled = env.FLIGHT_GATEWAY_ENABLED === 'true';

  const airports = [...new Set(
    String(env.FLIGHT_SUPPORTED_AIRPORTS ?? 'BDS,BRI')
      .split(',')
      .map(value => value.trim().toUpperCase())
      .filter(Boolean)
  )];

  if (
    !airports.length ||
    airports.some(code => !/^[A-Z]{3}$/.test(code))
  ) {
    throw new Error('FLIGHT_INVALID_AIRPORT_CONFIG');
  }

  const provider = env.FLIGHT_PROVIDER ?? 'oag';

  if (provider !== 'oag') {
    throw new Error('FLIGHT_UNSUPPORTED_PROVIDER');
  }

  const apiKey = env.OAG_API_KEY?.trim() || null;

  if (enabled && !apiKey) {
    throw new Error('FLIGHT_API_KEY_MISSING');
  }

  return Object.freeze({
    enabled,
    provider,
    apiKey,

    airports: Object.freeze(airports),

    dailyLimit: readInteger(
      env, 'FLIGHT_DAILY_LIMIT', 25, 1, 100000
    ),

    monthlyLimit: readInteger(
      env, 'FLIGHT_MONTHLY_LIMIT', 800, 1, 1000000
    ),

    rateLimit: readInteger(
      env, 'FLIGHT_RATE_LIMIT', 2, 1, 100
    ),

    timeoutMs: readInteger(
      env, 'FLIGHT_TIMEOUT_MS', 6000, 1000, 30000
    ),

    arrivalBufferMinutes: readInteger(
      env, 'FLIGHT_ARRIVAL_BUFFER_MINUTES', 30, 0, 180
    ),

    departureBufferMinutes: readInteger(
      env, 'FLIGHT_DEPARTURE_BUFFER_MINUTES', 90, 0, 360
    ),

    pageSize: readInteger(env, 'FLIGHT_PAGE_SIZE', 100, 1, 100),

    // Disabilitata fino alla verifica della licenza OAG.
    cacheEnabled: false
  });
}