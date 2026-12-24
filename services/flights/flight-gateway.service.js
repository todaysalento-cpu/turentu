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
    authorizeRequest: ({signal} = {}) => budget.authorizeRequest({signal, throwOnDenied:true})
  });

  // Shared cooldown contains only a reason and TTL, never OAG flight records.
  // This preserves the provider throttle after a process restart or another replica.
  const cooldownKey='turentu:{oag}:v1:provider-cooldown';
  const supportsCooldown=()=>redisClient?.isReady&&typeof redisClient.pTTL==='function'&&typeof redisClient.eval==='function';
  async function checkProviderCooldown(){
    if(!supportsCooldown())return;
    let ttl;try{ttl=await redisClient.pTTL(cooldownKey);}catch{return;}
    if(ttl>0){
      let reason=null;try{const r=await redisClient.get(cooldownKey);if(['OAG_QUOTA_EXCEEDED','OAG_RATE_LIMIT','OAG_RATE_OR_QUOTA'].includes(r))reason=r;}catch{}
      throw Object.assign(Error('FLIGHT_CIRCUIT_OPEN'),{code:'FLIGHT_CIRCUIT_OPEN',retryAfterSeconds:Math.max(1,Math.ceil(ttl/1000)),providerReason:reason});
    }
  }
  async function persistProviderCooldown(error){
    if(error.status!==429||!supportsCooldown())return;
    const ttl=Math.max(120,Number.isSafeInteger(error.retryAfterSeconds)?error.retryAfterSeconds:0)*1000;
    const reason=['OAG_QUOTA_EXCEEDED','OAG_RATE_LIMIT','OAG_RATE_OR_QUOTA'].includes(error.providerReason)?error.providerReason:'OAG_RATE_OR_QUOTA';
    try{await redisClient.eval("local old=redis.call('PTTL',KEYS[1]); if old<tonumber(ARGV[1]) then redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[1]); end; return 1",{keys:[cooldownKey],arguments:[String(ttl),reason]});}catch{console.warn('[FLIGHT] COOLDOWN_PERSIST_FAILED');}
  }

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

    await checkProviderCooldown();
    let result;
    try{result = await circuitBreaker.execute(() => provider.search({
      airport: airport.iata,
      direction,
      date: input.date,
      flightNumber: input.flightNumber,
      cursor: input.cursor
    }, { signal }));}catch(error){await persistProviderCooldown(error);throw error;}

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