
import test from 'node:test';
import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';

import {
 createDynamicRenderQueue,
 serializeCandidates
} from '../services/eventi/event-dynamic-render-queue.service.js';

const redisUrl =
 process.env.EVENT_RENDER_TEST_REDIS_URL;

if (redisUrl !== 'redis://127.0.0.1:6385') {
 throw new Error('LOCAL_TEST_REDIS_REQUIRED');
}

const candidate = {
 url: 'https://example.com/events?city=Lecce&region=Puglia',

 path: [],

 sampleCount: 20,
 score: 0.95,
 imageCoverage: 0,

 fieldMapping: {
  arrayPath: [],
  fields: {
   externalId: ['id'],
   title: ['nome'],
   start: ['inizio']
  }
 },

 imageMapping: {
  paths: []
 },

 mappingConfidence: {
  title: 1,
  start: 1
 },

 paginationConfig: {
  mode: 'unverified'
 },

 requiresApproval: true
};

async function withQueue(callback) {
 const redis = createClient({
  url: redisUrl,
  socket: {
   connectTimeout: 3000,
   reconnectStrategy: false
  }
 });

 redis.on('error', () => {});

 const prefix =
  'turentu:test:api-bridge-v2:' + randomUUID();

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

  await callback(queue, redis, key);

 } finally {
  try {
   await redis.del(key);
  } finally {
   await redis.quit();
  }
 }
}

async function startJob(queue) {
 const job = await queue.enqueue(
  'https://example.com/events'
 );

 const claimed = await queue.claim();

 assert.equal(claimed.id, job.id);
 assert.equal(claimed.state, 'RUNNING');

 return claimed;
}

test('real Redis preserves advanced metadata', async () => {
 await withQueue(async queue => {
  const job = await startJob(queue);

  const completed = await queue.complete(
   job.id,
   job.token,
   '<html>Events</html>',
   [candidate]
  );

  assert.equal(completed.state, 'COMPLETED');

  assert.deepEqual(
   completed.apiCandidates,
   JSON.parse(serializeCandidates([candidate]))
  );
 });
});

test('real Redis preserves empty root array paths', async () => {
 await withQueue(async queue => {
  const job = await startJob(queue);

  await queue.complete(
   job.id,
   job.token,
   '<html></html>',
   [candidate]
  );

  const stored = await queue.get(job.id);

  assert.deepEqual(
   stored.apiCandidates[0].path,
   []
  );

  assert.deepEqual(
   stored.apiCandidates[0].fieldMapping.arrayPath,
   []
  );
 });
});

test('real Redis preserves empty image mapping', async () => {
 await withQueue(async queue => {
  const job = await startJob(queue);

  await queue.complete(
   job.id,
   job.token,
   '<html></html>',
   [candidate]
  );

  const stored = await queue.get(job.id);

  assert.deepEqual(
   stored.apiCandidates[0].imageMapping.paths,
   []
  );
 });
});

test('real Redis stores metadata as JSON string', async () => {
 await withQueue(async (queue, redis, key) => {
  const job = await startJob(queue);

  await queue.complete(
   job.id,
   job.token,
   '<html></html>',
   [candidate]
  );

  const raw = JSON.parse(
   await redis.hGet(key, job.id)
  );

  assert.equal(
   typeof raw.apiCandidatesJson,
   'string'
  );

  assert.equal(raw.apiCandidates, undefined);

  assert.deepEqual(
   JSON.parse(raw.apiCandidatesJson),
   JSON.parse(serializeCandidates([candidate]))
  );
 });
});

test('real Redis reads legacy candidate records', async () => {
 await withQueue(async (queue, redis, key) => {
  const id = 'legacy-job';

  await redis.hSet(
   key,
   id,
   JSON.stringify({
    id,
    url: 'https://example.com/events',
    state: 'COMPLETED',
    attempts: 1,
    created: Date.now(),
    expires: Date.now() + 60000,
    html: '<html></html>',
    apiCandidates: [{
     url: 'https://example.com/events?app_code=78887',
     path: ['data'],
     sampleCount: 2,
     score: 1,
     imageCoverage: 0.5
    }]
   })
  );

  const stored = await queue.get(id);

  assert.equal(stored.state, 'COMPLETED');

  assert.deepEqual(
   stored.apiCandidates[0].path,
   ['data']
  );

  assert.equal(
   stored.apiCandidates[0].requiresApproval,
   true
  );
 });
});

test('real Redis recovers legacy empty root paths', async () => {
 await withQueue(async (queue, redis, key) => {
  const id = 'legacy-root';

  await redis.hSet(
   key,
   id,
   JSON.stringify({
    id,
    state: 'COMPLETED',
    attempts: 1,
    created: Date.now(),
    expires: Date.now() + 60000,
    apiCandidates: [{
     url: 'https://example.com/events',
     path: {},
     sampleCount: 2,
     score: 1,
     imageCoverage: 0
    }]
   })
  );

  const stored = await queue.get(id);

  assert.deepEqual(
   stored.apiCandidates[0].path,
   []
  );
 });
});

test('real Redis supports jobs without API metadata', async () => {
 await withQueue(async queue => {
  const job = await startJob(queue);

  await queue.complete(
   job.id,
   job.token,
   '<html></html>'
  );

  const stored = await queue.get(job.id);

  assert.equal(stored.state, 'COMPLETED');
  assert.equal(stored.apiCandidates, undefined);
  assert.equal(stored.apiCandidatesJson, undefined);
 });
});

test('real Redis rejects invalid lease tokens', async () => {
 await withQueue(async queue => {
  const job = await startJob(queue);

  await assert.rejects(
   queue.complete(
    job.id,
    'invalid-token',
    '<html></html>',
    [candidate]
   ),
   /RENDER_LEASE_LOST/
  );

  const stored = await queue.get(job.id);

  assert.equal(stored.state, 'RUNNING');
 });
});

test('real Redis rejects sensitive API parameters', async () => {
 await withQueue(async queue => {
  const job = await startJob(queue);

  assert.throws(
   () => queue.complete(
    job.id,
    job.token,
    '<html></html>',
    [{
     ...candidate,
     url: candidate.url + '&token=secret'
    }]
   ),
   /RENDER_CANDIDATES_INVALID/
  );

  const stored = await queue.get(job.id);

  assert.equal(stored.state, 'RUNNING');
  assert.equal(stored.apiCandidates, undefined);
 });
});

test('real Redis forces manual approval', async () => {
 await withQueue(async queue => {
  const job = await startJob(queue);

  await queue.complete(
   job.id,
   job.token,
   '<html></html>',
   [{
    ...candidate,
    requiresApproval: false,
    body: 'private-response'
   }]
  );

  const stored = await queue.get(job.id);

  assert.equal(
   stored.apiCandidates[0].requiresApproval,
   true
  );

  assert.equal(
   stored.apiCandidates[0].body,
   undefined
  );
 });
});
