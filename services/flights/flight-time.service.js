function formatLocal(timestamp, timezone) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });

  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(timestamp))
      .map(part => [part.type, part.value])
  );

  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`
  };
}

export function calculateTransferTime({
  flight,
  direction,
  routeDurationMinutes = null,
  arrivalBufferMinutes = 30,
  departureBufferMinutes = 90,
  timezone = 'Europe/Rome'
}) {
  if (!['arrivals', 'departures'].includes(direction)) {
    throw new Error('FLIGHT_INVALID_DIRECTION');
  }

  for (const value of [
    arrivalBufferMinutes,
    departureBufferMinutes
  ]) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error('FLIGHT_INVALID_BUFFER');
    }
  }

  const isArrival = direction === 'arrivals';

  const scheduledUtc = isArrival
    ? flight?.arrival?.scheduledUtc
    : flight?.departure?.scheduledUtc;

  const flightTimestamp = Date.parse(scheduledUtc);

  if (!Number.isFinite(flightTimestamp)) {
    throw new Error('FLIGHT_INVALID_SCHEDULE');
  }

  const airportTimestamp = isArrival
    ? flightTimestamp + arrivalBufferMinutes * 60000
    : flightTimestamp - departureBufferMinutes * 60000;

  let pickupTimestamp = airportTimestamp;

  if (!isArrival) {
    if (routeDurationMinutes == null) {
      pickupTimestamp = null;
    } else {
      if (
        !Number.isFinite(routeDurationMinutes) ||
        routeDurationMinutes < 0
      ) {
        throw new Error('FLIGHT_INVALID_ROUTE_DURATION');
      }

      pickupTimestamp = airportTimestamp -
        Math.ceil(routeDurationMinutes) * 60000;
    }
  }

  return {
    direction,
    timezone,
    flightScheduledUtc: new Date(
      flightTimestamp
    ).toISOString(),

    airportTargetUtc: new Date(
      airportTimestamp
    ).toISOString(),

    airportTargetLocal: formatLocal(
      airportTimestamp,
      timezone
    ),

    suggestedPickupUtc: pickupTimestamp === null
      ? null
      : new Date(pickupTimestamp).toISOString(),

    suggestedPickupLocal: pickupTimestamp === null
      ? null
      : formatLocal(pickupTimestamp, timezone),

    routeDurationRequired: pickupTimestamp === null,
    editable: true
  };
}