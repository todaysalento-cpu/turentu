import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeOagFlight,
  normalizeOagFlights
} from '../../services/flights/flight-normalizer.service.js';

import {
  deduplicateFlights,
  filterFlights,
  sortFlights
} from '../../services/flights/flight-deduplication.service.js';

function fixture(overrides = {}) {
  return {
    carrier: { iata: 'AZ' },
    flightNumber: 1620,
    serviceSuffix: '',
    departure: {
      airport: { iata: 'BDS' },
      date: {
        local: '2026-12-19',
        utc: '2026-12-19'
      },
      time: {
        local: '06:20',
        utc: '05:20'
      }
    },
    arrival: {
      airport: { iata: 'FCO' },
      date: {
        local: '2026-12-19',
        utc: '2026-12-19'
      },
      time: {
        local: '07:35',
        utc: '06:35'
      }
    },
    elapsedTime: 75,
    serviceType: { iata: 'J' },
    scheduleInstanceKey: 'schedule-az1620',
    statusKey: 'physical-001',
    ...overrides
  };
}

test('normalizza volo OAG', () => {
  const flight = normalizeOagFlight(fixture());

  assert.equal(flight.flightNumber, 'AZ1620');
  assert.equal(flight.departure.airport, 'BDS');
  assert.equal(flight.arrival.airport, 'FCO');
  assert.equal(flight.durationMinutes, 75);
});

test('mantiene orario UTC corretto', () => {
  const flight = normalizeOagFlight(fixture());

  assert.equal(
    flight.departure.scheduledUtc,
    '2026-12-19T05:20:00.000Z'
  );
});

test('mantiene orario locale', () => {
  const flight = normalizeOagFlight(fixture());

  assert.equal(
    flight.departure.scheduledLocal,
    '2026-12-19T06:20:00'
  );
});

test('gestisce cambio data tra locale e UTC', () => {
  const raw = fixture();

  raw.departure.date.utc = '2026-12-18';
  raw.departure.time.utc = '23:45';
  raw.departure.time.local = '00:45';

  const flight = normalizeOagFlight(raw);

  assert.equal(
    flight.departure.scheduledUtc,
    '2026-12-18T23:45:00.000Z'
  );
});

test('scarta record incompleti', () => {
  assert.equal(normalizeOagFlight(null), null);
  assert.equal(normalizeOagFlight({}), null);
  assert.equal(
    normalizeOagFlight(fixture({ arrival: null })),
    null
  );
});

test('riconosce codeshare', () => {
  const flight = normalizeOagFlight(fixture({
    carrier: { iata: 'KL' },
    flightNumber: 3421,
    codeshare: {
      operatingFlight: {
        code: 'AZ',
        serviceNumber: '1620'
      }
    }
  }));

  assert.equal(flight.flightNumber, 'KL3421');
  assert.equal(flight.operatingFlightNumber, 'AZ1620');
  assert.equal(flight.isCodeshare, true);
});

test('raggruppa codeshare mantenendo alias', () => {
  const flights = normalizeOagFlights([
    fixture({
      carrier: { iata: 'KL' },
      flightNumber: 3421,
      scheduleInstanceKey: 'schedule-kl3421',
      codeshare: {
        operatingFlight: {
          code: 'AZ',
          serviceNumber: '1620'
        }
      }
    }),
    fixture()
  ]);

  const result = deduplicateFlights(flights);

  assert.equal(result.length, 1);
  assert.equal(result[0].flightNumber, 'AZ1620');
  assert.ok(result[0].aliases.includes('KL3421'));
  assert.ok(result[0].aliases.includes('AZ1620'));
});

test('mantiene separati voli fisici differenti', () => {
  const flights = normalizeOagFlights([
    fixture(),
    fixture({
      flightNumber: 1622,
      statusKey: 'physical-002',
      scheduleInstanceKey: 'schedule-az1622'
    })
  ]);

  assert.equal(deduplicateFlights(flights).length, 2);
});

test('ricerca numero volo', () => {
  const flights = normalizeOagFlights([fixture()]);

  assert.equal(filterFlights(flights, 'az 1620').length, 1);
  assert.equal(filterFlights(flights, 'FR9999').length, 0);
});

test('ricerca aeroporto', () => {
  const flights = normalizeOagFlights([fixture()]);

  assert.equal(filterFlights(flights, 'FCO').length, 1);
});

test('ordina cronologicamente', () => {
  const late = fixture({
    statusKey: 'physical-002'
  });

  late.departure.time.utc = '10:00';
  late.departure.time.local = '11:00';

  const flights = normalizeOagFlights([
    late,
    fixture()
  ]);

  const sorted = sortFlights(flights, 'departures');

  assert.equal(sorted[0].physicalKey, 'physical-001');
});