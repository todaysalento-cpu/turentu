
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';

import {
 createDynamicRenderQueue
} from '../services/eventi/event-dynamic-render-queue.service.js';

const BASE =
 'https://regione.puglia.it/seguilestelle/';

test('Redis territorial fragment integration', async t => {

 const redisUrl =
  process.env.EVENT_RENDER_TEST_REDIS_URL;

 assert.ok(
  redisUrl,
  'EVENT_RENDER_TEST_REDIS_URL_REQUIRED'
 );

 const endpoint = new URL(redisUrl);

 assert.equal(endpoint.protocol, 'redis:');
 assert.equal(endpoint.hostname, '127.0.0.1');
 assert.equal(endpoint.port, '6385');

 const redis = createClient({
  url: redisUrl,
  socket: {
   connectTimeout: 5000,
   reconnectStrategy: false
  }
 });

 redis.on('error', () => {});

 const prefix =
  'turentu:test:fragment:' + randomUUID();

 const key = prefix + ':jobs';

 await redis.connect();

 try {

  const queue = createDynamicRenderQueue(
   redis,
   {
    prefix,
    enabled: true
   }
  );

  const options = {
   preserveFragment: true
  };

  let lecce;
  let brindisi;

  await t.test('distinct territorial jobs', async () => {

   lecce = await queue.enqueue(
    BASE + '#comune-8',
    options
   );

   brindisi = await queue.enqueue(
    BASE + '#comune-7',
    options
   );

   assert.notEqual(lecce.id, brindisi.id);

   assert.equal(
    lecce.url,
    BASE + '#comune-8'
   );

   assert.equal(
    brindisi.url,
    BASE + '#comune-7'
   );

  });

  await t.test('identical fragment deduplication', async () => {

   const duplicate = await queue.enqueue(
    BASE + '#comune-8',
    options
   );

   assert.equal(duplicate.id, lecce.id);

  });

  await t.test('default strips fragments', async () => {

   const first = await queue.enqueue(
    BASE + '#comune-8'
   );

   const second = await queue.enqueue(
    BASE + '#comune-7'
   );

   assert.equal(first.id, second.id);
   assert.equal(first.url, BASE);
   assert.notEqual(first.id, lecce.id);

  });

  await t.test('sensitive fragments never enter Redis', async () => {

   const before = await redis.hLen(key);

   for (const fragment of [
    'access_token=abc123',
    'session-12345',
    '%74oken',
    '../admin',
    'a'.repeat(257)
   ]) {

    assert.throws(
     () => queue.enqueue(
      BASE + '#' + fragment,
      options
     ),
     /RENDER_FRAGMENT_/
    );

   }

   assert.equal(
    await redis.hLen(key),
    before
   );

  });

  await t.test('fragment survives Redis retrieval', async () => {

   const stored = await queue.get(lecce.id);

   assert.equal(stored.id, lecce.id);

   assert.equal(
    stored.url,
    BASE + '#comune-8'
   );

  });

  await t.test('fragment survives worker lifecycle', async () => {

   const job = await queue.claim();

   assert.ok(job);

   const expected = new Map([
    [lecce.id, BASE + '#comune-8'],
    [brindisi.id, BASE + '#comune-7']
   ]);

   assert.ok(expected.has(job.id));

   assert.equal(
    job.url,
    expected.get(job.id)
   );

   assert.equal(job.state, 'RUNNING');

   const completed = await queue.complete(
    job.id,
    job.token,
    '<html><body>Eventi</body></html>'
   );

   assert.equal(
    completed.state,
    'COMPLETED'
   );

   assert.equal(completed.url, job.url);

   const stored = await queue.get(job.id);

   assert.equal(stored.url, job.url);
   assert.equal(stored.state, 'COMPLETED');

  });

  await t.test('only three unique jobs persisted', async () => {

   assert.equal(
    await redis.hLen(key),
    3
   );

  });

 } finally {

  try {
   await redis.del(key);
  } finally {
   await redis.quit();
  }

 }

});
