
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createClient } from 'redis';

import {
 createDynamicDiscoveryBridge
} from '../services/eventi/event-dynamic-discovery-bridge.service.js';

import {
 createDynamicRenderQueue
} from '../services/eventi/event-dynamic-render-queue.service.js';

const HOST = 'regione.puglia.it';

const URL =
 'https://regione.puglia.it/seguilestelle/#comune-8';

const OTHER_URL =
 'https://regione.puglia.it/seguilestelle/#comune-7';

const HTML =
 '<html><body><main>Calendario eventi</main></body></html>';

const CANDIDATE = {
 url: 'https://regione.puglia.it/seguilestelle/api/eventi?app_code=78887',
 sampleCount: 15,
 score: 0.95,
 imageCoverage: 0.8,
 path: ['data'],
 requiresApproval: true
};

test('Dynamic Discovery Bridge real Redis', async t => {

 const redisUrl =
  process.env.EVENT_RENDER_TEST_REDIS_URL;

 assert.ok(redisUrl);

 const endpoint = new globalThis.URL(redisUrl);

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
  'turentu:test:discovery-bridge:' + randomUUID();

 const key = prefix + ':jobs';

 await redis.connect();

 try {

  const bridge = createDynamicDiscoveryBridge({
   redis,
   enabled: true,
   allowedHosts: [HOST],
   prefix
  });

  const queue = createDynamicRenderQueue(redis, {
   enabled: true,
   prefix
  });

  let jobId;
  let claimed;

  await t.test('bridge ready', () => {

   assert.equal(
    bridge.availability(),
    'READY'
   );

  });

  await t.test('discovery enqueues page', async () => {

   const result = await bridge.request(URL);

   assert.equal(result.status, 'PENDING');

   jobId = result.jobId;

   assert.equal(
    jobId,
    createHash('sha256')
     .update(URL)
     .digest('hex')
   );

  });

  await t.test('repeated discovery deduplicates', async () => {

   const result = await bridge.request(URL);

   assert.equal(result.jobId, jobId);
   assert.equal(result.status, 'PENDING');

   assert.equal(
    await redis.hLen(key),
    1
   );

  });

  await t.test('worker claims territorial URL', async () => {

   claimed = await queue.claim();

   assert.ok(claimed);
   assert.equal(claimed.id, jobId);
   assert.equal(claimed.url, URL);
   assert.equal(claimed.state, 'RUNNING');

  });

  await t.test('discovery sees running worker', async () => {

   const result = await bridge.get(jobId, URL);

   assert.equal(result.status, 'RUNNING');
   assert.equal(result.html, null);

  });

  await t.test('worker completes HTML and API metadata', async () => {

   const result = await queue.complete(
    claimed.id,
    claimed.token,
    HTML,
    [CANDIDATE]
   );

   assert.equal(result.state, 'COMPLETED');
   assert.equal(result.html, HTML);

   assert.equal(
    result.apiCandidates.length,
    1
   );

  });

  await t.test('bridge retrieves HTML and API candidates', async () => {

   const result = await bridge.get(jobId, URL);

   assert.equal(result.status, 'COMPLETED');
   assert.equal(result.jobId, jobId);
   assert.equal(result.html, HTML);

   assert.equal(
    result.apiCandidates.length,
    1
   );

   const candidate = result.apiCandidates[0];

   assert.equal(candidate.url, CANDIDATE.url);
   assert.equal(candidate.sampleCount, 15);
   assert.equal(candidate.score, 0.95);
   assert.equal(candidate.imageCoverage, 0.8);
   assert.equal(candidate.requiresApproval, true);

   assert.deepEqual(candidate.path, ['data']);

  });

  await t.test('repeated discovery reuses completed cache', async () => {

   const result = await bridge.request(URL);

   assert.equal(result.status, 'COMPLETED');
   assert.equal(result.jobId, jobId);
   assert.equal(result.html, HTML);

   assert.equal(
    await redis.hLen(key),
    1
   );

  });

  await t.test('different territory creates separate job', async () => {

   const result = await bridge.request(OTHER_URL);

   assert.equal(result.status, 'PENDING');
   assert.notEqual(result.jobId, jobId);

   assert.equal(
    await redis.hLen(key),
    2
   );

  });

  await t.test('rejects mismatched territory retrieval', async () => {

   const result = await bridge.get(
    jobId,
    OTHER_URL
   );

   assert.equal(result.status, 'INVALID_JOB');
   assert.equal(result.html, null);
   assert.deepEqual(result.apiCandidates, []);

  });

  await t.test('rejects unauthorized domains', async () => {

   const result = await bridge.request(
    'https://example.com/eventi'
   );

   assert.equal(result.status, 'REJECTED');

   assert.equal(
    await redis.hLen(key),
    2
   );

  });

  await t.test('rejects sensitive fragments', async () => {

   const result = await bridge.request(
    'https://regione.puglia.it/#token=abc'
   );

   assert.equal(result.status, 'REJECTED');

   assert.equal(
    await redis.hLen(key),
    2
   );

  });

  await t.test('disabled bridge cannot access cache', async () => {

   const disabled = createDynamicDiscoveryBridge({
    redis,
    enabled: false,
    allowedHosts: [HOST],
    prefix
   });

   const result = await disabled.get(jobId, URL);

   assert.equal(result.status, 'DISABLED');
   assert.equal(result.html, null);

  });

  await t.test('missing job returns not found', async () => {

   const missingUrl =
    'https://regione.puglia.it/seguilestelle/#comune-6';

   const missingId = createHash('sha256')
    .update(missingUrl)
    .digest('hex');

   const result = await bridge.get(
    missingId,
    missingUrl
   );

   assert.equal(result.status, 'NOT_FOUND');

  });

 } finally {

  try {
   await redis.del(key);
  } finally {
   await redis.quit();
  }

 }

});
