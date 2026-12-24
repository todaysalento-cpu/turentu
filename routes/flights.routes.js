import { Router } from 'express';

import {
  createFlightGateway
} from '../services/flights/flight-gateway.service.js';

import {
  getFlightConfig
} from '../services/flights/flight-config.service.js';

import {
  calculateTransferTime
} from '../services/flights/flight-time.service.js';

import { redisClient } from '../redis.js';

// La disponibilita' del provider non deve impedire l'avvio di Viaggi/Eventi.
export function createFlightsRouter({ env=process.env, redis=redisClient, fetchImpl=globalThis.fetch }={}) {
const router = Router();
let config;
try {
  config = getFlightConfig(env);
} catch (error) {
  console.warn('[FLIGHT] CONFIG_DISABLED', error?.message?.startsWith('FLIGHT_') ? error.message : 'CONFIG_INVALID');
  config = getFlightConfig({});
}
const gateway = createFlightGateway({ redisClient: redis, config, fetchImpl });

router.get('/airports', (req, res) => {
  res.json({
    available: config.enabled,
    manualEntryAvailable: true,
    airports: gateway.listAirports()
  });
});

router.get('/search', async (req, res) => {
  res.set('Cache-Control', 'no-store');

  const {
    airport,
    direction,
    date,
    flightNumber,
    cursor
  } = req.query;

  const values = [
    airport,
    direction,
    date,
    flightNumber,
    cursor
  ];

  if (values.some(value =>
    value !== undefined &&
    typeof value !== 'string'
  )) {
    return res.status(400).json({
      error: 'FLIGHT_INVALID_QUERY',
      manualEntryAvailable: true
    });
  }

  if (
    !airport ||
    !date ||
    !['arrivals', 'departures'].includes(direction)
  ) {
    return res.status(400).json({
      error: 'FLIGHT_INVALID_QUERY',
      manualEntryAvailable: true
    });
  }

  const controller = new AbortController();

  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };

  res.once('close', onClose);

  try {
    const result = await gateway.search({
      airport,
      direction,
      date,
      flightNumber,
      cursor
    }, {
      signal: controller.signal
    });

    if (!controller.signal.aborted) {
      res.json(result);
    }

  } catch (error) {
    if (controller.signal.aborted) return;

    const code = error.code || error.message;

    const invalid = [
      'FLIGHT_AIRPORT_NOT_SUPPORTED',
      'FLIGHT_INVALID_DIRECTION',
      'OAG_INVALID_AIRPORT',
      'OAG_INVALID_DIRECTION',
      'OAG_INVALID_DATE',
      'OAG_INVALID_FLIGHT_NUMBER',
      'OAG_INVALID_CURSOR'
    ].includes(code);

    if (invalid) {
      return res.status(400).json({
        error: code,
        manualEntryAvailable: true
      });
    }

    const providerReason=['OAG_QUOTA_EXCEEDED','OAG_RATE_LIMIT','OAG_RATE_OR_QUOTA','OAG_PARAMETER_LIMIT'].includes(error.providerReason)?error.providerReason:null;
    const retryAfterSeconds=Number.isSafeInteger(error.retryAfterSeconds)&&error.retryAfterSeconds>0?error.retryAfterSeconds:null;
    if(retryAfterSeconds!==null)res.set('Retry-After',String(retryAfterSeconds));
    console.warn('[FLIGHT] SEARCH_FAILED', code, providerReason??'', retryAfterSeconds===null?'':`retry_after_seconds=${retryAfterSeconds}`);

    return res.status(503).json({
      available: false,
      reason: ['FLIGHT_DAILY_LIMIT','FLIGHT_MONTHLY_LIMIT','FLIGHT_RATE_LIMIT'].includes(code)?code:retryAfterSeconds!==null?'FLIGHT_RETRY_LATER':'FLIGHT_TEMPORARILY_UNAVAILABLE',
      ...(retryAfterSeconds!==null?{retryAfterSeconds}:{}),
      manualEntryAvailable: true,
      flights: []
    });

  } finally {
    res.removeListener('close', onClose);
  }
});

router.post('/transfer-time', (req, res) => {
  try {
    const {
      flight,
      direction,
      routeDurationMinutes
    } = req.body || {};

    const result = calculateTransferTime({
      flight,
      direction,
      routeDurationMinutes,
      arrivalBufferMinutes:
        config.arrivalBufferMinutes,
      departureBufferMinutes:
        config.departureBufferMinutes,
      timezone: 'Europe/Rome'
    });

    res.json(result);

  } catch {
    res.status(400).json({
      error: 'FLIGHT_INVALID_TRANSFER_TIME',
      manualEntryAvailable: true
    });
  }
});

return router;
}

export default createFlightsRouter();