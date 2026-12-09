import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { createDynamicRenderQueue } from '../services/eventi/event-dynamic-render-queue.service.js';
import { renderDynamicHtml } from '../services/eventi/event-dynamic-render.service.js';
import { processRenderJob } from '../workers/event-dynamic-render.worker.js';

const url = 'redis://127.0.0.1:6385';
test('Redis + worker + Chromium: dynamic HTML round trip', {
  skip: process.env.EVENT_RENDER_TEST_REDIS_URL !== url,
  timeout: 60000,
}, async () => {
  const redis = createClient({ url, socket: { connectTimeout: 5000, reconnectStrategy: false } });
  redis.on('error', error => console.error(error.message));
  const prefix = `turentu:event-render:test:${randomUUID()}`;
  await redis.connect();
  try {
    const queue = createDynamicRenderQueue(redis, { prefix, enabled: true });
    const job = await queue.enqueue('https://example.com/event');
    assert.equal(job.state, 'PENDING');
    let heartbeats = 0;
    const workerQueue = { ...queue, heartbeat: async (...args) => {
      const result = await queue.heartbeat(...args);
      heartbeats++;
      return result;
    } };
    const fixture = `<main id="event"></main><script>document.getElementById('event').textContent=['Evento','dinamico'].join(' ')</script>`;
    assert.equal(await processRenderJob(workerQueue, async requestedUrl => {
      assert.equal(requestedUrl, job.url);
      assert.equal((await queue.get(job.id)).state, 'RUNNING');
      assert.equal(await queue.claim(), null);
      return renderDynamicHtml(fixture);
    }, { heartbeatMs: 200 }), true);
    const result = await queue.get(job.id);
    assert.equal(result.state, 'COMPLETED');
    assert.equal(result.attempts, 1);
    assert.match(result.html, /<main id="event">Evento dinamico<\/main>/);
    assert.ok(heartbeats > 0, 'worker must renew its lease');
    assert.equal((await queue.enqueue(job.url)).html, result.html);
    assert.equal(await queue.claim(), null);
  } finally {
    try { await redis.del(`${prefix}:jobs`); } finally { await redis.quit(); }
  }
});
