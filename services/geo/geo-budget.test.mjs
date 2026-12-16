import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeoBudget } from './geo-budget.service.js';
test('reservation arguments and route cost', async () => {
  const b = createGeoBudget({
    dailyLimit: 2500,
    rateLimit: 4,
    redisClient: {
      isReady: true,
      eval: async (lua, o) => {
        assert.deepEqual(o.arguments.slice(0, 3), ['10', '2500', '4']);
        assert.equal(o.keys.length, 2);
        return 1;
      },
    },
  });
  assert.equal(await b.authorizeFallback('route', {}), true);
});
test('quota denied', async () => {
  const b = createGeoBudget({
    redisClient: { isReady: true, eval: async () => 0 },
  });
  assert.equal(await b.authorizeFallback('geocode', {}), false);
});
test('redis failure and unknown operation', async () => {
  const b = createGeoBudget({
    redisClient: {
      isReady: true,
      eval: async () => {
        throw Error('offline');
      },
    },
  });
  assert.equal(await b.authorizeFallback('geocode', {}), false);
  assert.equal(await b.authorizeFallback('matrix', {}), false);
  assert.equal(await createGeoBudget().authorizeFallback('route', {}), false);
});
test('invalid config and cancellation', async () => {
  assert.throws(() => createGeoBudget({ dailyLimit: 0 }));
  const c = new AbortController();
  c.abort();
  await assert.rejects(
    createGeoBudget().authorizeFallback('route', {}, { signal: c.signal }),
  );
});
test('daily and rate denials remain blocked, Redis errors stay private', async t => {
  const log = t.mock.method(console,'warn',()=>{});
  for (const [result,reason] of [[-1,'DAILY_LIMIT'],[-2,'RATE_LIMIT'],[null,'REDIS_EVAL_FAILED']]) {
    const b=createGeoBudget({redisClient:{isReady:true,eval:async()=>{
      if(result===null) throw Error('private-example');
      return result;
    }}});
    assert.equal(await b.authorizeFallback('route',{}),false);
    const line=JSON.stringify(log.mock.calls.at(-1).arguments);
    assert.ok(line.includes(reason));
    assert.ok(!line.includes('private-example'));
  }
});
