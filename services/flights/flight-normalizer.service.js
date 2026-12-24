function normalizeDateTime(date, time, utc = false) {
  if (!date || !time) return null;

  const value = `${date}T${time.length === 5 ? time + ':00' : time}`;

  if (utc) {
    const timestamp = Date.parse(`${value}Z`);

    return Number.isFinite(timestamp)
      ? new Date(timestamp).toISOString()
      : null;
  }

  return value;
}

function normalizeAirportSide(side) {
  return {
    airport: side?.airport?.iata || null,
    airportIcao: side?.airport?.icao || null,
    terminal: side?.terminal || null,
    country: side?.country?.code || null,

    localDate: side?.date?.local || null,
    localTime: side?.time?.local || null,

    scheduledLocal: normalizeDateTime(
      side?.date?.local,
      side?.time?.local
    ),

    scheduledUtc: normalizeDateTime(
      side?.date?.utc,
      side?.time?.utc,
      true
    )
  };
}

export function normalizeOagFlight(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const carrier = raw.carrier?.iata;
  const number = raw.flightNumber;
  const suffix = raw.serviceSuffix || '';

  if (!carrier || number == null) return null;

  const flightNumber = `${carrier}${number}${suffix}`;

  const operating = raw.codeshare?.operatingFlight;

  const operatingFlightNumber =
    operating?.code && operating?.serviceNumber
      ? `${operating.code}${operating.serviceNumber}${operating.suffix || ''}`
      : flightNumber;

  const departure = normalizeAirportSide(raw.departure);
  const arrival = normalizeAirportSide(raw.arrival);

  if (
    !departure.airport ||
    !arrival.airport ||
    !departure.scheduledUtc ||
    !arrival.scheduledUtc
  ) {
    return null;
  }

  const physicalKey = raw.statusKey || [
    operatingFlightNumber,
    departure.airport,
    arrival.airport,
    departure.scheduledUtc
  ].join('|');

  return {
    id: raw.scheduleInstanceKey || physicalKey,
    physicalKey,
    provider: 'oag',

    flightNumber,
    operatingFlightNumber,
    carrier,

    departure,
    arrival,

    durationMinutes: raw.elapsedTime ?? null,
    aircraft: raw.aircraftType?.iata || null,
    serviceType: raw.serviceType?.iata || null,

    scheduleKey: raw.scheduleInstanceKey || null,
    statusKey: raw.statusKey || null,

    isCodeshare: flightNumber !== operatingFlightNumber,

    aliases: [flightNumber, operatingFlightNumber]
      .filter((value, index, array) =>
        array.indexOf(value) === index
      )
  };
}

export function normalizeOagFlights(records) {
  if (!Array.isArray(records)) return [];

  return records
    .map(normalizeOagFlight)
    .filter(Boolean);
}