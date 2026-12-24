const AIRPORTS = Object.freeze([
  Object.freeze({
    iata: 'BDS',
    icao: 'LIBR',
    name: 'Aeroporto del Salento',
    city: 'Brindisi',
    country: 'IT',
    timezone: 'Europe/Rome'
  }),
  Object.freeze({
    iata: 'BRI',
    icao: 'LIBD',
    name: 'Aeroporto Karol Wojtyla',
    city: 'Bari',
    country: 'IT',
    timezone: 'Europe/Rome'
  })
]);

export function getFlightAirports(supported) {
  return AIRPORTS.filter(airport =>
    supported.includes(airport.iata)
  );
}

export function getFlightAirport(code, supported) {
  const normalized = String(code || '')
    .trim()
    .toUpperCase();

  return getFlightAirports(supported).find(
    airport => airport.iata === normalized
  ) || null;
}