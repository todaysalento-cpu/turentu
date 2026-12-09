
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
 createDynamicDiscoveryBridge
} from '../services/eventi/event-dynamic-discovery-bridge.service.js';

const URL =
 'https://regione.puglia.it/seguilestelle/#comune-8';

const ID = createHash('sha256')
 .update(URL)
 .digest('hex');

function setup({
 enabled = true,
 ready = true,
 allowedHosts = ['regione.puglia.it'],
 job = null,
 error = null
} = {}) {

 const calls = [];

 const redis = {
  isReady: ready,

  async eval(script, options) {

   calls.push(options);

   if (error) {
    throw error;
   }

   return JSON.stringify(job);

  }
 };

 const bridge = createDynamicDiscoveryBridge({
  redis,
  enabled,
  allowedHosts,
  prefix: 'turentu:test:bridge'
 });

 return { bridge, calls, redis };
}

test('disabled by default', async () => {

 const bridge = createDynamicDiscoveryBridge();

 assert.equal(
  bridge.availability(),
  'DISABLED'
 );

 assert.equal(
  (await bridge.request(URL)).status,
  'DISABLED'
 );

});

test('disabled bridge never accesses Redis', async () => {

 const { bridge, calls } = setup({
  enabled: false
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'DISABLED'
 );

 assert.equal(calls.length, 0);

});

test('missing Redis is unavailable', async () => {

 const bridge = createDynamicDiscoveryBridge({
  enabled: true
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'UNAVAILABLE'
 );

});

test('Redis not ready', async () => {

 const { bridge, calls } = setup({
  ready: false
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'UNAVAILABLE'
 );

 assert.equal(calls.length, 0);

});

test('ready Redis', () => {

 const { bridge } = setup();

 assert.equal(
  bridge.availability(),
  'READY'
 );

});

test('rejects unauthorized domains', async () => {

 const { bridge, calls } = setup();

 assert.equal(
  (await bridge.request(
   'https://example.com/eventi'
  )).status,
  'REJECTED'
 );

 assert.equal(calls.length, 0);

});

test('rejects deceptive subdomains', async () => {

 const { bridge, calls } = setup();

 assert.equal(
  (await bridge.request(
   'https://regione.puglia.it.example.com/'
  )).status,
  'REJECTED'
 );

 assert.equal(calls.length, 0);

});

test('rejects sensitive fragments', async () => {

 const { bridge, calls } = setup();

 assert.equal(
  (await bridge.request(
   'https://regione.puglia.it/#token=abc'
  )).status,
  'REJECTED'
 );

 assert.equal(calls.length, 0);

});

test('rejects HTTP URLs', async () => {

 const { bridge, calls } = setup();

 assert.equal(
  (await bridge.request(
   'http://regione.puglia.it/'
  )).status,
  'REJECTED'
 );

 assert.equal(calls.length, 0);

});

test('rejects embedded credentials', async () => {

 const { bridge, calls } = setup();

 assert.equal(
  (await bridge.request(
   'https://user:password@regione.puglia.it/'
  )).status,
  'REJECTED'
 );

 assert.equal(calls.length, 0);

});

test('enqueues territorial URL unchanged', async () => {

 const { bridge, calls } = setup({
  job: {
   id: ID,
   url: URL,
   state: 'PENDING'
  }
 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'PENDING');
 assert.equal(result.jobId, ID);

 assert.equal(
  calls[0].arguments[0],
  'enqueue'
 );

 assert.equal(
  calls[0].arguments[1],
  ID
 );

 assert.equal(
  calls[0].arguments[3],
  URL
 );

 assert.equal(
  calls[0].keys[0],
  'turentu:test:bridge:jobs'
 );

});

test('returns running state', async () => {

 const { bridge } = setup({
  job: {
   id: ID,
   url: URL,
   state: 'RUNNING'
  }
 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'RUNNING');
 assert.equal(result.html, null);

});

test('returns failed state', async () => {

 const { bridge } = setup({
  job: {
   id: ID,
   url: URL,
   state: 'FAILED'
  }
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'FAILED'
 );

});

test('returns completed HTML', async () => {

 const html = '<html>Eventi Lecce</html>';

 const { bridge } = setup({
  job: {
   id: ID,
   url: URL,
   state: 'COMPLETED',
   html
  }
 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.jobId, ID);
 assert.equal(result.html, html);
 assert.deepEqual(result.apiCandidates, []);

});

test('rejects completed job without HTML', async () => {

 const { bridge } = setup({
  job: {
   id: ID,
   url: URL,
   state: 'COMPLETED'
  }
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'INVALID_JOB'
 );

});

test('rejects oversized HTML', async () => {

 const { bridge } = setup({
  job: {
   id: ID,
   url: URL,
   state: 'COMPLETED',
   html: 'a'.repeat(2097153)
  }
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'INVALID_JOB'
 );

});

test('rejects mismatched job URL', async () => {

 const { bridge } = setup({
  job: {
   id: ID,
   url: URL.replace('comune-8', 'comune-7'),
   state: 'COMPLETED',
   html: '<html></html>'
  }
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'INVALID_JOB'
 );

});

test('rejects unknown job state', async () => {

 const { bridge } = setup({
  job: {
   id: ID,
   url: URL,
   state: 'UNKNOWN'
  }
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'INVALID_JOB'
 );

});

test('handles queue capacity', async () => {

 const { bridge } = setup({
  error: new Error('RENDER_QUEUE_FULL')
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'QUEUE_FULL'
 );

});

test('handles Redis errors', async () => {

 const { bridge } = setup({
  error: new Error('Connection lost')
 });

 assert.equal(
  (await bridge.request(URL)).status,
  'UNAVAILABLE'
 );

});

test('rejects invalid job identifier', async () => {

 const { bridge, calls } = setup();

 assert.equal(
  (await bridge.get('invalid', URL)).status,
  'REJECTED'
 );

 assert.equal(calls.length, 0);

});

test('retrieves existing job', async () => {

 const { bridge, calls } = setup({
  job: {
   id: ID,
   url: URL,
   state: 'COMPLETED',
   html: '<html>Eventi</html>'
  }
 });

 const result = await bridge.get(ID, URL);

 assert.equal(result.status, 'COMPLETED');

 assert.equal(
  calls[0].arguments[0],
  'get'
 );

 assert.equal(
  calls[0].arguments[1],
  ID
 );

});

test('handles missing or expired job', async () => {

 const { bridge } = setup();

 assert.equal(
  (await bridge.get(ID, URL)).status,
  'NOT_FOUND'
 );

});

test('checks Redis readiness on each request', async () => {

 const { bridge, redis, calls } = setup();

 redis.isReady = false;

 assert.equal(
  (await bridge.request(URL)).status,
  'UNAVAILABLE'
 );

 assert.equal(calls.length, 0);

 redis.isReady = true;

 assert.equal(
  bridge.availability(),
  'READY'
 );

});
