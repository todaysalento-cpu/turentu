
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 createBackendDynamicDiscovery
} from '../services/eventi/event-dynamic-discovery-backend.service.js';

const HOST = 'regione.puglia.it';

const URL =
 'https://regione.puglia.it/seguilestelle/#comune-8';

const ENV = {
 EVENT_DYNAMIC_RENDER_ENABLED: 'true',
 EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS: HOST
};

function setup({
 env = ENV,
 ready = true,
 handler
} = {}) {

 const calls = [];

 const redis = {
  isReady: ready,

  async eval(script, options) {

   calls.push(options);

   if (handler) {
    return handler(options);
   }

   return JSON.stringify({
    id: options.arguments[1],
    url: options.arguments[3],
    state: 'PENDING'
   });

  }

 };

 const adapter = createBackendDynamicDiscovery({
  redis,
  env
 });

 return { adapter, calls, redis };

}

test('disabled by default', async () => {

 const { adapter, calls } = setup({ env: {} });

 assert.equal(adapter.availability(), 'DISABLED');
 assert.equal(adapter.isAllowed(URL), false);
 assert.equal((await adapter.request(URL)).status, 'DISABLED');
 assert.equal(calls.length, 0);

});

test('enabled adapter uses ready Redis', () => {

 const { adapter } = setup();

 assert.equal(adapter.availability(), 'READY');

});

test('unavailable Redis does not consume budget', async () => {

 const { adapter, calls } = setup({ ready: false });

 assert.equal(
  (await adapter.request(URL)).status,
  'UNAVAILABLE'
 );

 assert.equal(adapter.diagnostics().requested, 0);
 assert.equal(calls.length, 0);

});

test('default configuration', () => {

 const { adapter } = setup();

 assert.equal(adapter.diagnostics().timeoutMs, 2000);
 assert.equal(adapter.diagnostics().maxJobs, 3);
 assert.equal(adapter.diagnostics().remaining, 3);

});

test('custom configuration', () => {

 const { adapter } = setup({
  env: {
   ...ENV,
   EVENT_DYNAMIC_RENDER_TIMEOUT_MS: '1500',
   EVENT_DYNAMIC_RENDER_MAX_JOBS_PER_RUN: '5'
  }
 });

 assert.equal(adapter.diagnostics().timeoutMs, 1500);
 assert.equal(adapter.diagnostics().maxJobs, 5);

});

test('invalid configuration uses safe defaults', () => {

 const { adapter } = setup({
  env: {
   ...ENV,
   EVENT_DYNAMIC_RENDER_TIMEOUT_MS: '-1',
   EVENT_DYNAMIC_RENDER_MAX_JOBS_PER_RUN: '999'
  }
 });

 assert.equal(adapter.diagnostics().timeoutMs, 2000);
 assert.equal(adapter.diagnostics().maxJobs, 3);

});

test('normalizes and deduplicates allowed hosts', () => {

 const { adapter } = setup({
  env: {
   ...ENV,
   EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS:
    ' Regione.Puglia.IT, regione.puglia.it, example.org, '
  }
 });

 assert.equal(adapter.diagnostics().allowedHosts, 2);
 assert.equal(adapter.isAllowed(URL), true);
 assert.equal(adapter.isAllowed('https://example.org/'), true);

});

test('empty allowlist rejects requests', async () => {

 const { adapter, calls } = setup({
  env: {
   EVENT_DYNAMIC_RENDER_ENABLED: 'true'
  }
 });

 assert.equal(adapter.isAllowed(URL), false);
 assert.equal((await adapter.request(URL)).status, 'REJECTED');
 assert.equal(calls.length, 0);

});

test('rejects unauthorized domains', async () => {

 const { adapter, calls } = setup();

 assert.equal(
  (await adapter.request('https://example.com/')).status,
  'REJECTED'
 );

 assert.equal(adapter.diagnostics().requested, 0);
 assert.equal(calls.length, 0);

});

test('rejects deceptive subdomains', () => {

 const { adapter } = setup();

 assert.equal(
  adapter.isAllowed('https://regione.puglia.it.example.com/'),
  false
 );

});

test('rejects sensitive fragments', async () => {

 const { adapter, calls } = setup();

 assert.equal(
  (await adapter.request(
   'https://regione.puglia.it/#token=abc'
  )).status,
  'REJECTED'
 );

 assert.equal(calls.length, 0);

});

test('preserves territorial fragment', async () => {

 const { adapter, calls } = setup();

 const result = await adapter.request(URL);

 assert.equal(result.status, 'PENDING');
 assert.equal(calls[0].arguments[3], URL);

});

test('deduplicates repeated requests', async () => {

 const { adapter, calls } = setup();

 const first = await adapter.request(URL);
 const second = await adapter.request(URL);

 assert.equal(first.jobId, second.jobId);
 assert.equal(calls.length, 1);
 assert.equal(adapter.diagnostics().requested, 1);

});

test('deduplicates concurrent requests', async () => {

 const { adapter, calls } = setup();

 const results = await Promise.all(
  Array.from({ length: 10 }, () => adapter.request(URL))
 );

 assert.equal(calls.length, 1);
 assert.equal(adapter.diagnostics().requested, 1);

 assert.ok(
  results.every(result => result.status === 'PENDING')
 );

});

test('different territories consume separate budget', async () => {

 const { adapter, calls } = setup();

 const first = await adapter.request(URL);

 const second = await adapter.request(
  URL.replace('comune-8', 'comune-7')
 );

 assert.notEqual(first.jobId, second.jobId);
 assert.equal(calls.length, 2);
 assert.equal(adapter.diagnostics().remaining, 1);

});

test('enforces maximum requests per run', async () => {

 const { adapter, calls } = setup();

 for (const territory of [1, 2, 3]) {

  const result = await adapter.request(
   URL.replace('comune-8', 'comune-' + territory)
  );

  assert.equal(result.status, 'PENDING');

 }

 assert.equal(
  (await adapter.request(URL)).status,
  'BUDGET_EXHAUSTED'
 );

 assert.equal(calls.length, 3);
 assert.equal(adapter.diagnostics().remaining, 0);

});

test('existing request remains accessible after budget exhaustion', async () => {

 const { adapter, calls } = setup({
  env: {
   ...ENV,
   EVENT_DYNAMIC_RENDER_MAX_JOBS_PER_RUN: '1'
  }
 });

 const first = await adapter.request(URL);

 const rejected = await adapter.request(
  URL.replace('comune-8', 'comune-7')
 );

 const repeated = await adapter.request(URL);

 assert.equal(rejected.status, 'BUDGET_EXHAUSTED');
 assert.equal(first.jobId, repeated.jobId);
 assert.equal(calls.length, 1);

});

test('concurrent distinct requests respect budget', async () => {

 const { adapter, calls } = setup();

 const results = await Promise.all(
  Array.from({ length: 10 }, (_, index) =>
   adapter.request(
    URL.replace('comune-8', 'comune-' + index)
   )
  )
 );

 assert.equal(
  results.filter(r => r.status === 'PENDING').length,
  3
 );

 assert.equal(
  results.filter(r => r.status === 'BUDGET_EXHAUSTED').length,
  7
 );

 assert.equal(calls.length, 3);

});

test('separate executions have independent budgets', async () => {

 const first = setup();
 const second = setup();

 await first.adapter.request(URL);

 assert.equal(first.adapter.diagnostics().requested, 1);
 assert.equal(second.adapter.diagnostics().requested, 0);

});

test('Redis failure is handled conservatively', async () => {

 const { adapter } = setup({
  handler: () => {
   throw new Error('Redis unavailable');
  }
 });

 assert.equal(
  (await adapter.request(URL)).status,
  'UNAVAILABLE'
 );

 assert.equal(adapter.diagnostics().requested, 1);

});

test('get delegates to bridge without consuming budget', async () => {

 const { adapter, calls } = setup({
  handler: options => {

   return JSON.stringify({
    id: options.arguments[1],
    url: URL,
    state: 'COMPLETED',
    html: '<html>Eventi Lecce</html>'
   });

  }
 });

 const first = await adapter.request(URL);

 const result = await adapter.get(first.jobId, URL);

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.html, '<html>Eventi Lecce</html>');
 assert.equal(adapter.diagnostics().requested, 1);
 assert.equal(calls[1].arguments[0], 'get');

});

test('diagnostics do not expose Redis credentials', () => {

 const { adapter } = setup();

 assert.deepEqual(adapter.diagnostics(), {
  enabled: true,
  availability: 'READY',
  allowedHosts: 1,
  timeoutMs: 2000,
  maxJobs: 3,
  requested: 0,
  remaining: 3
 });

});
