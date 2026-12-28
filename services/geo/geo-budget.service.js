// Atomic shared quota; Redis server time, rolling one-second window.
const LUA = `
local t=redis.call('TIME')
local now=tonumber(t[1])*1000000+tonumber(t[2])
local day=math.floor(tonumber(t[1])/86400)
local stored=redis.call('HGET',KEYS[1],'day')
local used=0
if stored==tostring(day) then used=tonumber(redis.call('HGET',KEYS[1],'used') or '0') end
redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now-1000000)
if used+tonumber(ARGV[1])>tonumber(ARGV[2]) then return -1 end
if redis.call('ZCARD',KEYS[2])>=tonumber(ARGV[3]) then return -2 end
redis.call('HSET',KEYS[1],'day',day,'used',used+tonumber(ARGV[1]))
redis.call('EXPIRE',KEYS[1],172800)
redis.call('ZADD',KEYS[2],now,ARGV[4])
redis.call('PEXPIRE',KEYS[2],2000)
if KEYS[3] then redis.call('SET',KEYS[3],day,'EX',120) end
return 1`;
// Only settle once, using the day captured by Redis on reservation.
const SETTLE = `
local day=redis.call('GET',KEYS[2])
if not day or day~=redis.call('HGET',KEYS[1],'day') then return 0 end
local amount=tonumber(ARGV[1])
if amount>tonumber(redis.call('HGET',KEYS[1],'used') or '0') then return 0 end
redis.call('DEL',KEYS[2])
redis.call('HINCRBY',KEYS[1],'used',-amount)
return 1`;
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
export function createGeoBudget({
  redisClient,
  dailyLimit = Number(process.env.GEOAPIFY_DAILY_CREDIT_LIMIT ?? 2500),
  rateLimit = Number(process.env.GEOAPIFY_REQUESTS_PER_SECOND ?? 4),
  prefix = 'turentu:{geoapify}:v1',
  routeRateRetries = 0,
  routeRateWaitMs = 1100,
  wait = (ms, signal) => sleep(ms, undefined, {signal}),
} = {}) {
  if (
    !Number.isSafeInteger(dailyLimit) ||
    dailyLimit < 1 ||
    !Number.isSafeInteger(rateLimit) ||
    rateLimit < 1 ||
    !Number.isSafeInteger(routeRateRetries) || routeRateRetries < 0 || routeRateRetries > 3 ||
    !Number.isSafeInteger(routeRateWaitMs) || routeRateWaitMs < 1000 || routeRateWaitMs > 2000
  )
    throw Error('GEO_BUDGET_INVALID_CONFIG');
  const pending = new WeakMap();
  const supported = new Set(['autocomplete', 'geocode', 'reverse', 'route']);
  return {
    // Standard two-waypoint drive only. No options or alternative routes.
    // https://apidocs.geoapify.com/docs/routing/routing/
    async settleDrive(input, meters) {
      const token=pending.get(input);
      if (!token) return;
      pending.delete(input);
      if (!Number.isFinite(meters) || meters<=0) return;
      const unused=9-Math.floor(meters/500000);
      if (unused<=0) return;
      try {
        await redisClient.eval(SETTLE,{keys:[prefix+':daily',token],arguments:[String(unused)]});
      } catch {
        console.warn('[GEO] SETTLEMENT_FAILED');
      }
    },
    async authorizeFallback(operation, input, { signal } = {}) {
      signal?.throwIfAborted();
      if (!supported.has(operation) || !redisClient?.isReady) return false;
      const token = operation==='route' && input && typeof input==='object'
        ? prefix+':hold:'+randomUUID() : null;
      const credits = operation === 'route' ? 10 : 1;
      try {
        let result;
        // A rolling one-second rate refusal is not a daily quota refusal.
        // Wait for a slot and reserve atomically again, with a fixed retry cap.
        // No credits or provider requests are consumed by a denied reservation.
        for (let attempt=0;;attempt++) {
          signal?.throwIfAborted();
          result = await redisClient.eval(LUA, {
            keys: [prefix + ':daily', prefix + ':rate', ...(token ? [token] : [])],
            arguments: [String(credits), String(dailyLimit), String(rateLimit), randomUUID()],
          });
          signal?.throwIfAborted();
          if (Number(result) !== -2 || operation !== 'route' || attempt >= routeRateRetries) break;
          await wait(routeRateWaitMs, signal);
        }
        if (Number(result) !== 1) {
          const reason = Number(result) === -1 ? 'DAILY_LIMIT' :
            Number(result) === -2 ? 'RATE_LIMIT' : 'RESERVATION_DENIED';
          console.warn('[GEO]', reason, { dailyLimit, rateLimit, credits });
        }
        if (token && Number(result)===1) pending.set(input,token);
        return Number(result) === 1;
      } catch (e) {
        signal?.throwIfAborted();
        console.warn('[GEO] REDIS_EVAL_FAILED');
        return false;
      }
    },
  };
}
