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
        assert.equal(o.keys.length, 3);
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
test('standard drive settles once, distance thresholds and invalid responses',async()=>{
 for(const [meters,refund] of [[53503,9],[499999,9],[500000,8],[1000000,7],[0,0],[NaN,0],[4500000,0]]){
  const calls=[], input={};
  const b=createGeoBudget({redisClient:{isReady:true,eval:async(lua,args)=>{calls.push(args);return 1;}}});
  assert.equal(await b.authorizeFallback('route',input),true);
  await Promise.all([b.settleDrive(input,meters),b.settleDrive(input,meters)]);
  assert.equal(calls.length,refund?2:1);
  if(refund){
   assert.equal(calls[0].keys[2],calls[1].keys[1]);
   assert.equal(calls[1].arguments[0],String(refund));
  }
 }
});
