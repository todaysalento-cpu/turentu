export function deduplicateFlights(flights) {
  const groups = new Map();

  for (const flight of flights || []) {
    if (!flight?.physicalKey) continue;

    const existing = groups.get(flight.physicalKey);

    if (!existing) {
      groups.set(flight.physicalKey, {
        ...flight,
        aliases: [...new Set(flight.aliases || [])]
      });

      continue;
    }

    const aliases = [...new Set([
      ...existing.aliases,
      ...(flight.aliases || [])
    ])];

    // Preferisce il record del volo operativo.
    const preferred =
      existing.isCodeshare && !flight.isCodeshare
        ? flight
        : existing;

    groups.set(flight.physicalKey, {
      ...preferred,
      aliases
    });
  }

  return [...groups.values()];
}

export function sortFlights(flights, direction) {
  const field = direction === 'arrivals'
    ? 'arrival'
    : 'departure';

  return [...flights].sort((a, b) =>
    (a[field]?.scheduledUtc || '').localeCompare(
      b[field]?.scheduledUtc || ''
    )
  );
}

export function filterFlights(flights, query) {
  const q = String(query || '')
    .toUpperCase()
    .replace(/\s+/g, '');

  if (!q) return flights;

  return flights.filter(flight => {
    const values = [
      flight.flightNumber,
      flight.operatingFlightNumber,
      flight.carrier,
      flight.departure?.airport,
      flight.arrival?.airport,
      ...(flight.aliases || [])
    ];

    return values.some(value =>
      String(value || '').toUpperCase().includes(q)
    );
  });
}