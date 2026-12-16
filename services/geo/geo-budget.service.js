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
return 1`;
import { randomUUID } from 'node:crypto';
export function createGeoBudget({
  redisClient,
  dailyLimit = Number(process.env.GEOAPIFY_DAILY_CREDIT_LIMIT ?? 2500),
  rateLimit = Number(process.env.GEOAPIFY_REQUESTS_PER_SECOND ?? 4),
  prefix = 'turentu:{geoapify}:v1',
} = {}) {
  if (
    !Number.isSafeInteger(dailyLimit) ||
    dailyLimit < 1 ||
    !Number.isSafeInteger(rateLimit) ||
    rateLimit < 1
  )
    throw Error('GEO_BUDGET_INVALID_CONFIG');
  const supported = new Set(['autocomplete', 'geocode', 'reverse', 'route']);
  return {
    async authorizeFallback(operation, input, { signal } = {}) {
      signal?.throwIfAborted();
      if (!supported.has(operation) || !redisClient?.isReady) return false;
      // Conservative provisional reservation; verify actual provider billing before enabling.
      const credits = operation === 'route' ? 10 : 1;
      try {
        const result = await redisClient.eval(LUA, {
          keys: [prefix + ':daily', prefix + ':rate'],
          arguments: [
            String(credits),
            String(dailyLimit),
            String(rateLimit),
            randomUUID(),
          ],
        });
        signal?.throwIfAborted();
        if (Number(result) !== 1) {
          const reason = Number(result) === -1 ? 'DAILY_LIMIT' :
            Number(result) === -2 ? 'RATE_LIMIT' : 'RESERVATION_DENIED';
          console.warn('[GEO]', reason, { dailyLimit, rateLimit, credits });
        }
        return Number(result) === 1;
      } catch (e) {
        signal?.throwIfAborted();
        console.warn('[GEO] REDIS_EVAL_FAILED');
        return false;
      }
    },
  };
}
