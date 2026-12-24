import { randomUUID } from 'node:crypto';

const LUA = `
local t = redis.call('TIME')
local seconds = tonumber(t[1])
local now = seconds * 1000000 + tonumber(t[2])
local day = math.floor(seconds / 86400)

local dailyLimit = tonumber(ARGV[1])
local monthlyLimit = tonumber(ARGV[2])
local rateLimit = tonumber(ARGV[3])
local month = ARGV[4]
local token = ARGV[5]
local expectedDay = tonumber(ARGV[6])

if day ~= expectedDay then
  return -4
end

local storedDay = redis.call('HGET', KEYS[1], 'day')
local dailyUsed = 0

if storedDay == tostring(day) then
  dailyUsed = tonumber(
    redis.call('HGET', KEYS[1], 'used') or '0'
  )
end

local storedMonth = redis.call('HGET', KEYS[2], 'month')
local monthlyUsed = 0

if storedMonth == month then
  monthlyUsed = tonumber(
    redis.call('HGET', KEYS[2], 'used') or '0'
  )
end

redis.call(
  'ZREMRANGEBYSCORE',
  KEYS[3],
  '-inf',
  now - 1000000
)

if dailyUsed >= dailyLimit then
  return -1
end

if monthlyUsed >= monthlyLimit then
  return -2
end

if redis.call('ZCARD', KEYS[3]) >= rateLimit then
  return -3
end

redis.call(
  'HSET', KEYS[1],
  'day', day,
  'used', dailyUsed + 1
)

redis.call(
  'HSET', KEYS[2],
  'month', month,
  'used', monthlyUsed + 1
)

redis.call('EXPIRE', KEYS[1], 172800)
redis.call('EXPIRE', KEYS[2], 3456000)

redis.call('ZADD', KEYS[3], now, token)
redis.call('PEXPIRE', KEYS[3], 2000)

return 1
`;

export function createFlightBudget({
  redisClient,
  dailyLimit = Number(
    process.env.FLIGHT_DAILY_LIMIT ?? 25
  ),
  monthlyLimit = Number(
    process.env.FLIGHT_MONTHLY_LIMIT ?? 800
  ),
  rateLimit = Number(
    process.env.FLIGHT_RATE_LIMIT ?? 2
  ),
  prefix = 'turentu:{oag}:v1',
  clock = () => new Date()
} = {}) {

  for (const value of [
    dailyLimit,
    monthlyLimit,
    rateLimit
  ]) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error('FLIGHT_BUDGET_INVALID_CONFIG');
    }
  }

  async function authorizeRequest({ signal, throwOnDenied = false } = {}) {
    signal?.throwIfAborted();

    if (!redisClient?.isReady) {
      return false;
    }

    let result, now;
    try {
      now = clock();
      const month = now.toISOString().slice(0, 7);
      const day = Math.floor(
        now.getTime() / 86400000
      );

      result = Number(
        await redisClient.eval(LUA, {
          keys: [
            prefix + ':daily',
            prefix + ':monthly',
            prefix + ':rate'
          ],
          arguments: [
            String(dailyLimit),
            String(monthlyLimit),
            String(rateLimit),
            month,
            randomUUID(),
            String(day)
          ]
        })
      );

      signal?.throwIfAborted();

      if (result !== 1) {
        const reasons = {
          '-1': 'DAILY_LIMIT',
          '-2': 'MONTHLY_LIMIT',
          '-3': 'RATE_LIMIT',
          '-4': 'CLOCK_MISMATCH'
        };

        console.warn(
          '[FLIGHT]',
          reasons[result] || 'BUDGET_DENIED'
        );
      }

    } catch {
      signal?.throwIfAborted();

      console.warn('[FLIGHT] REDIS_EVAL_FAILED');

      return false;
    }
    if (throwOnDenied && [-1,-2,-3].includes(result)) {
      const ms = now.getTime();
      const nextDay = (Math.floor(ms / 86400000) + 1) * 86400000;
      const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
      const code = result === -1 ? 'FLIGHT_DAILY_LIMIT' : result === -2 ? 'FLIGHT_MONTHLY_LIMIT' : 'FLIGHT_RATE_LIMIT';
      const retryAfterSeconds = result === -3 ? 1 : Math.max(1, Math.ceil(((result === -1 ? nextDay : nextMonth) - ms) / 1000));
      throw Object.assign(new Error(code), { code, retryAfterSeconds });
    }
    return result === 1;
  }

  return { authorizeRequest };
}