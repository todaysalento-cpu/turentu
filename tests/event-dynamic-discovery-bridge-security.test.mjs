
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
 timeoutMs = 100,
 handler,
 nativeAbort = true
} = {}) {

 const calls = [];
 const signals = [];

 const redis = {
  isReady: true,

  async eval(script, options) {

   calls.push(options);

   return handler
    ? handler(null)
    : JSON.stringify({
       id: ID,
       url: URL,
       state: 'PENDING'
      });

  }
 };

 if (nativeAbort) {

  redis.withCommandOptions = options => {

   signals.push(options.abortSignal);

   return {

    async eval(script, commandOptions) {

     calls.push(commandOptions);

     return handler
      ? handler(options.abortSignal)
      : JSON.stringify({
         id: ID,
         url: URL,
         state: 'PENDING'
        });

    }

   };

  };

 }

 const bridge = createDynamicDiscoveryBridge({
  redis,
  enabled: true,
  allowedHosts: ['regione.puglia.it'],
  timeoutMs
 });

 return { bridge, calls, signals, redis };

}

test('rejects invalid timeout configuration', () => {

 for (const timeoutMs of [
  0, 99, 10001, -1, 1.5, '2000', NaN
 ]) {

  assert.throws(
   () => createDynamicDiscoveryBridge({ timeoutMs }),
   /RENDER_TIMEOUT_CONFIG_INVALID/
  );

 }

});

test('accepts timeout boundaries', () => {

 for (const timeoutMs of [100, 2000, 10000]) {

  assert.doesNotThrow(
   () => createDynamicDiscoveryBridge({ timeoutMs })
  );

 }

});

test('passes native AbortSignal to Redis', async () => {

 const { bridge, signals } = setup();

 const result = await bridge.request(URL);

 assert.equal(result.status, 'PENDING');
 assert.equal(signals.length, 1);
 assert.ok(signals[0] instanceof AbortSignal);
 assert.equal(signals[0].aborted, false);

});

test('aborts stalled Redis command', async () => {

 const { bridge, signals } = setup({

  handler: signal => new Promise((resolve, reject) => {

   signal.addEventListener(
    'abort',
    () => reject(new Error('Command aborted')),
    { once: true }
   );

  })

 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'TIMEOUT');
 assert.equal(signals[0].aborted, true);
 assert.equal(result.html, null);
 assert.deepEqual(result.apiCandidates, []);

});

test('timeout also protects get operation', async () => {

 const { bridge, signals } = setup({

  handler: signal => new Promise((resolve, reject) => {

   signal.addEventListener(
    'abort',
    () => reject(new Error('Command aborted')),
    { once: true }
   );

  })

 });

 const result = await bridge.get(ID, URL);

 assert.equal(result.status, 'TIMEOUT');
 assert.equal(signals[0].aborted, true);

});

test('timeout works when Redis ignores abort', async () => {

 const { bridge, signals } = setup({

  handler: () => new Promise(() => {})

 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'TIMEOUT');
 assert.equal(signals[0].aborted, true);

});

test('timeout works without native abort support', async () => {

 const { bridge } = setup({

  nativeAbort: false,

  handler: () => new Promise(() => {})

 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'TIMEOUT');

});

test('rejects wrong job hash returned by Redis', async () => {

 const { bridge } = setup({

  handler: () => JSON.stringify({
   id: '0'.repeat(64),
   url: URL,
   state: 'COMPLETED',
   html: '<html>Invalid identity</html>'
  })

 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'INVALID_JOB');
 assert.equal(result.html, null);

});

test('rejects missing job identifier', async () => {

 const { bridge } = setup({

  handler: () => JSON.stringify({
   url: URL,
   state: 'COMPLETED',
   html: '<html>Invalid identity</html>'
  })

 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'INVALID_JOB');

});

test('rejects mismatched hash before accessing Redis', async () => {

 const { bridge, calls, signals } = setup();

 const result = await bridge.get(
  '0'.repeat(64),
  URL
 );

 assert.equal(result.status, 'INVALID_JOB');
 assert.equal(calls.length, 0);
 assert.equal(signals.length, 0);

});

test('rejects mismatched territorial URL', async () => {

 const { bridge, calls } = setup();

 const result = await bridge.get(
  ID,
  URL.replace('comune-8', 'comune-7')
 );

 assert.equal(result.status, 'INVALID_JOB');
 assert.equal(calls.length, 0);

});

test('accepts coherent hash and URL', async () => {

 const { bridge, calls } = setup();

 const result = await bridge.get(ID, URL);

 assert.equal(result.status, 'PENDING');
 assert.equal(result.jobId, ID);
 assert.equal(calls.length, 1);

});

test('uses independent signals for concurrent commands', async () => {

 const { bridge, signals } = setup();

 const results = await Promise.all([
  bridge.request(URL),
  bridge.request(URL),
  bridge.get(ID, URL)
 ]);

 assert.equal(signals.length, 3);
 assert.equal(new Set(signals).size, 3);

 assert.ok(
  results.every(result => result.status === 'PENDING')
 );

});

test('clears timeout after successful operation', async () => {

 const { bridge, signals } = setup();

 const result = await bridge.request(URL);

 assert.equal(result.status, 'PENDING');

 await new Promise(resolve => setTimeout(resolve, 150));

 assert.equal(signals[0].aborted, false);

});

test('ordinary Redis error is not classified as timeout', async () => {

 const { bridge } = setup({

  handler: () => {
   throw new Error('Redis connection lost');
  }

 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'UNAVAILABLE');

});

test('late Redis rejection is safely handled', async () => {

 const { bridge } = setup({

  handler: () => new Promise((resolve, reject) => {

   setTimeout(
    () => reject(new Error('Late Redis failure')),
    200
   );

  })

 });

 const result = await bridge.request(URL);

 assert.equal(result.status, 'TIMEOUT');

 await new Promise(resolve => setTimeout(resolve, 150));

});
