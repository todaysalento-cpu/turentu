import { createFlightCircuitBreaker } from './flight-circuit-breaker.service.js';
import { getFlightConfig } from './flight-config.service.js';

import {
  getFlightAirport,
  getFlightAirports
} from './flight-airports.service.js';

import {
  createFlightBudget
} from './flight-budget.service.js';

import {
  createOagProvider
} from './providers/flight-oag.provider.js';

import {
  normalizeOagFlights
} from './flight-normalizer.service.js';

import {
  deduplicateFlights,
  sortFlights
} from './flight-deduplication.service.js';

export function createFlightGateway({
  redisClient,
  config = getFlightConfig(),
  fetchImpl = globalThis.fetch
} = {}) {

  const circuitBreaker = createFlightCircuitBreaker();
  const budget = createFlightBudget({
    redisClient,
    dailyLimit: config.dailyLimit,
    monthlyLimit: config.monthlyLimit,
    rateLimit: config.rateLimit
  });

  const provider = createOagProvider({
    apiKey: config.apiKey,
    timeoutMs: config.timeoutMs,
    pageSize: config.pageSize,
    fetchImpl,
    authorizeRequest: () => budget.authorizeRequest()
  });

  function listAirports() {
    return getFlightAirports(config.airports);
  }

  async function search(input, { signal } = {}) {
    if (!config.enabled) {
      return {
        available: false,
        reason: 'FLIGHT_GATEWAY_DISABLED',
        manualEntryAvailable: true,
        flights: []
      };
    }

    const airport = getFlightAirport(
      input?.airport,
      config.airports
    );

    if (!airport) {
      throw new Error('FLIGHT_AIRPORT_NOT_SUPPORTED');
    }

    const direction = input?.direction;

    if (!['arrivals', 'departures'].includes(direction)) {
      throw new Error('FLIGHT_INVALID_DIRECTION');
    }

    const result = await circuitBreaker.execute(() => provider.search({
      airport: airport.iata,
      direction,
      date: input.date,
      flightNumber: input.flightNumber,
      cursor: input.cursor
    }, { signal }));

    const normalized = normalizeOagFlights(result.data)
      .filter(flight => {
        const side = direction === 'arrivals'
          ? flight.arrival
          : flight.departure;

        return side.airport === airport.iata &&
          side.localDate === input.date;
      });

    const flights = sortFlights(
      deduplicateFlights(normalized),
      direction
    );

    return {
      available: true,
      provider: config.provider,
      airport,
      direction,
      date: input.date,
      manualEntryAvailable: true,
      flights,
      paging: {
        ...result.paging,
        returnedFlights: flights.length
      }
    };
  }

  return {
    listAirports,
    search
  };
}