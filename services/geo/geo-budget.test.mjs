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
test('route on rate refusal waits, retries reservation and settles just once',async()=>{
 const calls=[], waits=[],input={};
 const b=createGeoBudget({routeRateRetries:2,routeRateWaitMs:1100,
   wait:async ms=>waits.push(ms),redisClient:{isReady:true,eval:async(lua,args)=>{calls.push(args);return calls.length===1?-2:1;}}});
 assert.equal(await b.authorizeFallback('route',input),true);
 assert.deepEqual(waits,[1100]);assert.equal(calls.length,2);
 assert.equal(calls[0].keys[2],calls[1].keys[2]);
 await b.settleDrive(input,104809);assert.equal(calls.length,3);assert.equal(calls[2].arguments[0],'9');
});
test('daily refusal and nonroute never wait; route rate retry is bounded',async()=>{
 for(const [operation,answer,expectedCalls,expectedWaits] of [['route',-1,1,0],['geocode',-2,1,0],['route',-2,3,2],['route',0,1,0]]){
   let count=0,waits=0;
   const b=createGeoBudget({routeRateRetries:2,wait:async()=>{waits++},redisClient:{isReady:true,eval:async()=>{count++;return answer;}}});
   assert.equal(await b.authorizeFallback(operation,{}),false);
   assert.equal(count,expectedCalls);assert.equal(waits,expectedWaits);
 }
});
test('aborted rate wait makes no subsequent reservation',async()=>{
 const ac=new AbortController();let calls=0;
 const b=createGeoBudget({routeRateRetries:2,wait:async()=>ac.abort(),redisClient:{isReady:true,eval:async()=>{calls++;return -2;}}});
 await assert.rejects(b.authorizeFallback('route',{}, {signal:ac.signal}));
 assert.equal(calls,1);
});
