import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { createDynamicRenderQueue } from '../services/eventi/event-dynamic-render-queue.service.js';

test('queue disabled by default', async () => {
  await assert.rejects(createDynamicRenderQueue(null).claim(), /RENDER_QUEUE_DISABLED/);
});
test('isolated Redis queue: dedup, exclusive claim, fencing, retry and cache', { skip: process.env.EVENT_RENDER_TEST_REDIS_URL !== 'redis://127.0.0.1:6385' }, async () => {
  const redis = createClient({url: process.env.EVENT_RENDER_TEST_REDIS_URL});
  const prefix = `turentu:event-render:test:${randomUUID()}`;
  await redis.connect();
  try {
    const q = createDynamicRenderQueue(redis, {prefix, enabled:true});
    const [a,b] = await Promise.all([q.enqueue('https://example.com/event'),q.enqueue('https://example.com/event#x')]);
    assert.equal(a.id,b.id);
    const [x,y] = await Promise.all([q.claim(),q.claim()]);
    const j=x||y; assert.ok(j); assert.equal(x&&y,null);
    await assert.rejects(q.complete(j.id,'wrong','html'), /RENDER_LEASE_LOST/);
    await q.heartbeat(j.id,j.token);
    await q.fail(j.id,j.token);
    const retry=await q.claim(); assert.equal(retry.attempts,2);
    const candidate={url:'https://example.com/events?app_code=78887',path:['data'],sampleCount:2,score:1,imageCoverage:.5,requiresApproval:true};
    await q.complete(retry.id,retry.token,'<h1>Event</h1>',[candidate]);
    assert.equal((await q.get(j.id)).apiCandidates[0].url,candidate.url);
    assert.equal((await q.get(j.id)).apiCandidates[0].requiresApproval,true);
    assert.equal((await q.get(j.id)).html,'<h1>Event</h1>');
    assert.equal(await q.claim(),null);
    const c=await q.enqueue('https://example.com/other');
    const first=await q.claim(); await q.fail(c.id,first.token);
    const second=await q.claim(); await q.fail(c.id,second.token);
    assert.equal((await q.get(c.id)).state,'FAILED');
  } finally { await redis.del(`${prefix}:jobs`); await redis.quit(); }
});
