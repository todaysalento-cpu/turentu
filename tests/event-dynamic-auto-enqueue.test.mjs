import {
 createDynamicSourceAuthorization
} from '../services/eventi/event-dynamic-source-authorization.service.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 createDynamicAutoEnqueue
} from '../services/eventi/event-dynamic-auto-enqueue.service.js';

const HOST = 'regione.puglia.it';

const URL =
 'https://regione.puglia.it/seguilestelle/#comune-8';

const DYNAMIC_HTML = `
<html>
<body>
 <div id="app"></div>
 <script src="/app.js"></script>
</body>
</html>
`;

const STATIC_HTML = `
<html>
<body>
 <main>
  <article>
   <h1>Concerto a Lecce</h1>
   <time datetime="2026-12-20">
    20 dicembre 2026
   </time>
  </article>
 </main>
</body>
</html>
`;

function fixture({
 env = {},
 backend = {},
 permission = {},
 authorization = {},
 job = {}
} = {}) {

 const calls = {
  availability: 0,
  allowed: [],
  authorization: [],
  request: []
 };

 const service = createDynamicAutoEnqueue({

  env: {
   EVENT_DYNAMIC_RENDER_ENABLED: 'true',
   EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS: HOST,
   ...env
  },

  backend: {

   availability() {

    calls.availability++;

    return 'READY';

   },

   isAllowed(url) {

    calls.allowed.push(url);

    return true;

   },

   async request(url) {

    calls.request.push(url);

    return {
     status: 'PENDING',
     jobId: 'a'.repeat(64),
     html: null,
     apiCandidates: [],
     ...job
    };

   },

   diagnostics() {

    return {
     enabled: true,
     maxJobs: 3
    };

   },

   ...backend

  },

  authorization: {

   async authorize(url) {

    calls.authorization.push(url);

    return {
     authorized: true,
     status: 'AUTHORIZED',
     sourceId: '42',
     hostname: HOST,
     navigationUrl: url,
     ...permission
    };

   },

   ...authorization

  }

 });

 return {

  service,

  calls,

  inspect(extra = {}) {

   return service.inspect({

    url: URL,
    html: DYNAMIC_HTML,
    eventCount: 0,

    ...extra

   });

  }

 };

}

test('ignores static event page', async () => {

 const f = fixture();

 const result = await f.inspect({
  html: STATIC_HTML,
  eventCount: 1
 });

 assert.equal(result.status, 'NOT_DYNAMIC');
 assert.equal(result.dynamic, false);
 assert.equal(f.calls.request.length, 0);
 assert.equal(f.calls.authorization.length, 0);

});

test('ignores dynamic page with existing events', async () => {

 const f = fixture();

 const result = await f.inspect({
  eventCount: 5
 });

 assert.equal(result.status, 'NOT_DYNAMIC');
 assert.equal(f.calls.request.length, 0);

});

test('ignores empty HTML', async () => {

 const f = fixture();

 const result = await f.inspect({
  html: ''
 });

 assert.equal(result.status, 'NOT_DYNAMIC');
 assert.equal(f.calls.request.length, 0);

});

test('respects disabled rendering feature', async () => {

 const f = fixture({
  env: {
   EVENT_DYNAMIC_RENDER_ENABLED: 'false'
  }
 });

 const result = await f.inspect();

 assert.equal(result.status, 'DISABLED');
 assert.equal(result.dynamic, true);
 assert.equal(f.calls.availability, 0);
 assert.equal(f.calls.authorization.length, 0);
 assert.equal(f.calls.request.length, 0);

});

test('handles unavailable Redis', async () => {

 const f = fixture({
  backend: {
   availability: () => 'UNAVAILABLE'
  }
 });

 const result = await f.inspect();

 assert.equal(result.status, 'UNAVAILABLE');
 assert.equal(f.calls.authorization.length, 0);
 assert.equal(f.calls.request.length, 0);

});

test('rejects unauthorized hostname', async () => {

 const f = fixture();

 const result = await f.inspect({
  url: 'https://example.org/eventi/'
 });

 assert.equal(
  result.status,
  'INVALID_NAVIGATION_URL'
 );

 assert.equal(f.calls.authorization.length, 0);
 assert.equal(f.calls.request.length, 0);

});

test('rejects empty environmental allowlist', async () => {

 const f = fixture({
  env: {
   EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS: ''
  }
 });

 const result = await f.inspect();

 assert.equal(
  result.status,
  'INVALID_NAVIGATION_URL'
 );

 assert.equal(f.calls.request.length, 0);

});

test('rejects sensitive query parameters', async () => {

 const f = fixture();

 const result = await f.inspect({
  url: 'https://' + HOST + '/eventi/?token=private'
 });

 assert.equal(
  result.status,
  'SENSITIVE_QUERY_PARAMETER'
 );

 assert.equal(f.calls.authorization.length, 0);
 assert.equal(f.calls.request.length, 0);

 assert.ok(
  !JSON.stringify(result).includes('private')
 );

});

test('requires explicit query policy', async () => {

 const f = fixture();

 const result = await f.inspect({
  url: 'https://' + HOST + '/eventi/?page=2'
 });

 assert.equal(
  result.status,
  'QUERY_POLICY_REQUIRED'
 );

 assert.equal(f.calls.authorization.length, 0);
 assert.equal(f.calls.request.length, 0);

});

test('rejects sensitive navigation fragment', async () => {

 const f = fixture();

 const result = await f.inspect({
  url: 'https://' + HOST + '/eventi/#token-123'
 });

 assert.equal(
  result.status,
  'INVALID_NAVIGATION_URL'
 );

 assert.equal(f.calls.request.length, 0);

});

test('respects backend allowlist', async () => {

 const f = fixture({
  backend: {
   isAllowed: () => false
  }
 });

 const result = await f.inspect();

 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(f.calls.authorization.length, 0);
 assert.equal(f.calls.request.length, 0);

});

test('rejects unregistered PostgreSQL source', async () => {

 const f = fixture({
  permission: {
   authorized: false,
   status: 'SOURCE_NOT_REGISTERED'
  }
 });

 const result = await f.inspect();

 assert.equal(
  result.status,
  'SOURCE_NOT_REGISTERED'
 );

 assert.equal(f.calls.request.length, 0);

});

test('rejects disabled PostgreSQL source', async () => {

 const f = fixture({
  permission: {
   authorized: false,
   status: 'SOURCE_DISABLED'
  }
 });

 const result = await f.inspect();

 assert.equal(result.status, 'SOURCE_DISABLED');
 assert.equal(f.calls.request.length, 0);

});

test('handles unavailable PostgreSQL', async () => {

 const f = fixture({
  permission: {
   authorized: false,
   status: 'DATABASE_UNAVAILABLE'
  }
 });

 const result = await f.inspect();

 assert.equal(
  result.status,
  'DATABASE_UNAVAILABLE'
 );

 assert.equal(f.calls.request.length, 0);

});

test('rejects authorization URL mismatch', async () => {

 const f = fixture({
  permission: {
   navigationUrl:
    'https://' + HOST + '/different/'
  }
 });

 const result = await f.inspect();

 assert.equal(
  result.status,
  'AUTHORIZATION_URL_MISMATCH'
 );

 assert.equal(f.calls.request.length, 0);

});

test('automatically enqueues authorized dynamic page', async () => {

 const f = fixture();

 const result = await f.inspect();

 assert.equal(result.status, 'PENDING');
 assert.equal(result.dynamic, true);
 assert.equal(result.sourceId, '42');
 assert.equal(result.jobId, 'a'.repeat(64));

 assert.deepEqual(f.calls.authorization, [URL]);
 assert.deepEqual(f.calls.request, [URL]);

 assert.ok(result.score >= 45);
 assert.ok(result.reasons.length > 0);

});

test('preserves distinct territorial fragments', async () => {

 const f = fixture();

 const second = URL.replace(
  'comune-8',
  'comune-7'
 );

 await f.inspect();

 await f.inspect({
  url: second
 });

 assert.deepEqual(
  f.calls.request,
  [URL, second]
 );

});

test('returns running job status', async () => {

 const f = fixture({
  job: {
   status: 'RUNNING'
  }
 });

 const result = await f.inspect();

 assert.equal(result.status, 'RUNNING');
 assert.equal(result.html, null);

});

test('returns completed rendered HTML', async () => {

 const html = '<html>Rendered events</html>';

 const f = fixture({
  job: {
   status: 'COMPLETED',
   html
  }
 });

 const result = await f.inspect();

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.html, html);

});

function validApiCandidate(overrides = {}) {
 return {
  url: 'https://' + HOST + '/api/eventi',
  sampleCount: 15,
  score: 0.95,
  imageCoverage: 0.8,
  path: ['data'],
  fieldMapping: {
   arrayPath: ['data'],
   fields: { externalId: ['id'], title: ['nome'], start: ['inizio'] }
  },
  ...overrides
 };
}

test('returns API candidates from completed job', async () => {
 const f = fixture({ job: {
  status: 'COMPLETED', apiCandidates: [validApiCandidate()]
 } });
 const result = await f.inspect();
 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.apiCandidates.length, 1);
 assert.equal(result.apiCandidates[0].url, validApiCandidate().url);
 assert.equal(result.apiCandidates[0].sourceId, '42');
 assert.equal(result.apiCandidates[0].sourceHostname, HOST);
 assert.equal(result.apiCandidates[0].requiresApproval, true);
 assert.equal(result.apiRecovery.status, 'COMPLETED');
 assert.equal(result.apiRecovery.diagnostics.associated, 1);
 assert.deepEqual(f.calls.authorization, [URL, URL]);
});

test('rejects incomplete API metadata without losing HTML', async () => {
 const html = '<html>Rendered events</html>';
 const f = fixture({ job: { status: 'COMPLETED', html,
  apiCandidates: [{ url: validApiCandidate().url, requiresApproval: true }]
 } });
 const result = await f.inspect();
 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.html, html);
 assert.deepEqual(result.apiCandidates, []);
 assert.equal(result.apiRecovery.diagnostics.rejected, 1);
});

test('rejects external API hostname', async () => {
 const f = fixture({ job: { status: 'COMPLETED', apiCandidates: [
  validApiCandidate({ url: 'https://example.org/api/eventi' })
 ] } });
 const result = await f.inspect();
 assert.deepEqual(result.apiCandidates, []);
 assert.equal(result.apiRecovery.diagnostics.rejected, 1);
});

test('deduplicates API pagination and forces manual approval', async () => {
 const f = fixture({ job: { status: 'COMPLETED', apiCandidates: [
  validApiCandidate({ url: validApiCandidate().url + '?page=1', approved: true, requiresApproval: false }),
  validApiCandidate({ url: validApiCandidate().url + '?page=2' })
 ] } });
 const result = await f.inspect();
 assert.equal(result.apiCandidates.length, 1);
 assert.equal(result.apiCandidates[0].requiresApproval, true);
 assert.equal(result.apiCandidates[0].approved, undefined);
 assert.equal(result.apiRecovery.diagnostics.duplicates, 1);
});
for (const status of [
 'SOURCE_DISABLED',
 'SOURCE_NOT_REGISTERED',
 'DATABASE_UNAVAILABLE',
 'DATABASE_TIMEOUT',
 'SOURCE_ID_MISMATCH',
 'AUTHORIZATION_FAILED'
]) {
 test('rejects HTML and API after rendering: ' + status, async () => {
  let calls = 0;
  const html = '<html>Rendered events</html>';
  const f = fixture({
   authorization: { async authorize(url) {
    calls++;
    const permission = { authorized: true, status: 'AUTHORIZED', sourceId: '42', hostname: HOST, navigationUrl: url };
    if (calls === 1) return permission;
    if (status === 'AUTHORIZATION_FAILED') throw new Error('PRIVATE_ERROR');
    if (status === 'SOURCE_ID_MISMATCH') return { ...permission, sourceId: '43' };
    return { ...permission, authorized: false, status };
   } },
   job: { status: 'COMPLETED', html, apiCandidates: [validApiCandidate()] }
  });
  const result = await f.inspect();
  assert.equal(calls, 2);
  assert.equal(result.status, status);
  assert.equal(result.html, null);
  assert.deepEqual(result.apiCandidates, []);
  assert.equal(result.sourceId, null);
  assert.equal(result.jobId, null);
  assert.equal(result.apiRecovery, undefined);
  assert.equal(f.calls.request.length, 1);
  assert.equal(JSON.stringify(result).includes('PRIVATE_ERROR'), false);
 });
}

test('does not expose incomplete job payload', async () => {

 const f = fixture({
  job: {
   status: 'PENDING',
   html: '<html>Incomplete</html>',
   apiCandidates: [{test: true}]
  }
 });

 const result = await f.inspect();

 assert.equal(result.html, null);
 assert.deepEqual(result.apiCandidates, []);

});

test('handles invalid completed candidate collection', async () => {

 const f = fixture({
  job: {
   status: 'COMPLETED',
   apiCandidates: {}
  }
 });

 const result = await f.inspect();

 assert.deepEqual(result.apiCandidates, []);

});

test('propagates operational queue statuses', async () => {

 for (const status of [
  'BUDGET_EXHAUSTED',
  'QUEUE_FULL',
  'TIMEOUT',
  'UNAVAILABLE',
  'FAILED'
 ]) {

  const f = fixture({
   job: {
    status,
    jobId: null
   }
  });

  const result = await f.inspect();

  assert.equal(result.status, status);
  assert.equal(result.html, null);
  assert.deepEqual(result.apiCandidates, []);

 }

});

test('handles authorization exception safely', async () => {

 const f = fixture({
  authorization: {
   async authorize() {
    throw new Error('PRIVATE_DATABASE_ERROR');
   }
  }
 });

 const result = await f.inspect();

 assert.equal(
  result.status,
  'AUTO_ENQUEUE_FAILED'
 );

 assert.equal(f.calls.request.length, 0);

 assert.ok(
  !JSON.stringify(result)
   .includes('PRIVATE_DATABASE_ERROR')
 );

});

test('handles queue exception safely', async () => {

 const f = fixture({
  backend: {
   async request() {
    throw new Error('PRIVATE_REDIS_ERROR');
   }
  }
 });

 const result = await f.inspect();

 assert.equal(
  result.status,
  'AUTO_ENQUEUE_FAILED'
 );

 assert.ok(
  !JSON.stringify(result)
   .includes('PRIVATE_REDIS_ERROR')
 );

});

test('rechecks source authorization on each inspection', async () => {

 let enabled = true;

 const f = fixture({
  authorization: {
   async authorize(url) {

    return {
     authorized: enabled,
     status: enabled
      ? 'AUTHORIZED'
      : 'SOURCE_DISABLED',
     sourceId: '42',
     navigationUrl: url
    };

   }
  }
 });

 const first = await f.inspect();

 enabled = false;

 const second = await f.inspect();

 assert.equal(first.status, 'PENDING');
 assert.equal(second.status, 'SOURCE_DISABLED');
 assert.equal(f.calls.request.length, 1);

});

test('exposes backend diagnostics', () => {

 const f = fixture();

 assert.deepEqual(
  f.service.diagnostics(),
  {
   enabled: true,
   maxJobs: 3
  }
 );

});

function realAuthorizationFixture({
 handler,
 job = {},
 env = {}
} = {}) {

 const databaseCalls = [];

 const db = {

  async query(sql, params) {

   databaseCalls.push({sql, params});

   return handler(sql, params);

  }

 };

 const authorization =
  createDynamicSourceAuthorization({

   db,

   allowedHosts: [HOST],

   timeoutMs: 100

  });

 const f = fixture({

  env,

  job,

  authorization

 });

 return {
  ...f,
  databaseCalls
 };

}

function authorizedDatabaseResponse() {

 return {

  rows: [{

   id: '42',

   dominio: HOST,

   ricerca_abilitata: true

  }]

 };

}

function deferredDatabaseResponse() {

 let resolve;
 let reject;

 const promise = new Promise((res, rej) => {

  resolve = res;
  reject = rej;

 });

 return {
  promise,
  resolve,
  reject
 };

}

test('real authorization deadline prevents rendering enqueue', async () => {

 const pending = deferredDatabaseResponse();

 const f = realAuthorizationFixture({

  handler: () => pending.promise

 });

 try {

  const result = await f.inspect();

  assert.equal(result.status, 'DATABASE_TIMEOUT');

  assert.equal(result.dynamic, true);

  assert.equal(result.sourceId, null);

  assert.equal(result.jobId, null);

  assert.equal(result.html, null);

  assert.deepEqual(result.apiCandidates, []);

  assert.equal(f.databaseCalls.length, 1);

  assert.equal(f.calls.request.length, 0);

 } finally {

  pending.resolve(
   authorizedDatabaseResponse()
  );

 }

 await new Promise(
  resolve => setImmediate(resolve)
 );

 assert.equal(f.calls.request.length, 0);

});

test('real reauthorization deadline rejects HTML and API candidates', async () => {

 const pending = deferredDatabaseResponse();

 const html = '<html>Rendered events</html>';

 let calls = 0;

 const f = realAuthorizationFixture({

  handler: () => {

   calls++;

   if (calls === 1) {

    return authorizedDatabaseResponse();

   }

   return pending.promise;

  },

  job: {

   status: 'COMPLETED',

   html,

   apiCandidates: [
    validApiCandidate()
   ]

  }

 });

 let result;

 try {

  result = await f.inspect();

  assert.equal(result.status, 'DATABASE_TIMEOUT');

  assert.equal(result.html, null);

  assert.deepEqual(result.apiCandidates, []);

  assert.equal(result.sourceId, null);
  assert.equal(result.jobId, null);
  assert.equal(result.apiRecovery, undefined);

  assert.equal(f.databaseCalls.length, 2);

  assert.equal(f.calls.request.length, 1);

 } finally {

  pending.resolve(
   authorizedDatabaseResponse()
  );

 }

 await new Promise(
  resolve => setImmediate(resolve)
 );

 assert.deepEqual(result.apiCandidates, []);

 assert.equal(result.status, 'DATABASE_TIMEOUT');
 assert.equal(result.html, null);
 assert.equal(result.sourceId, null);
 assert.equal(result.jobId, null);
 assert.equal(result.apiRecovery, undefined);
 assert.equal(f.databaseCalls.length, 2);
 assert.equal(f.calls.request.length, 1);

});

test('real statement timeout prevents rendering enqueue', async () => {

 const f = realAuthorizationFixture({

  handler: () => {

   const error = new Error(
    'PRIVATE_DATABASE_DETAILS'
   );

   error.code = '57014';

   throw error;

  }

 });

 const result = await f.inspect();

 assert.equal(result.status, 'DATABASE_TIMEOUT');

 assert.equal(f.calls.request.length, 0);

 assert.equal(f.databaseCalls.length, 1);

 assert.ok(
  !JSON.stringify(result).includes(
   'PRIVATE_DATABASE_DETAILS'
  )
 );

});

test('real authorization saturation rejects third inspection', async () => {

 const pending = deferredDatabaseResponse();

 const f = realAuthorizationFixture({

  handler: () => pending.promise

 });

 const first = f.inspect();

 const second = f.inspect();

 try {

  const third = await f.inspect();

  assert.equal(third.status, 'DATABASE_TIMEOUT');

  assert.equal(f.databaseCalls.length, 2);

  assert.equal(f.calls.request.length, 0);

 } finally {

  pending.resolve(
   authorizedDatabaseResponse()
  );

  const results = await Promise.all([
   first,
   second
  ]);

  assert.equal(results[0].status, 'PENDING');

  assert.equal(results[1].status, 'PENDING');

 }

 assert.equal(f.calls.request.length, 2);

});

test('real authorization recovers after statement timeout', async () => {

 let calls = 0;

 const f = realAuthorizationFixture({

  handler: () => {

   calls++;

   if (calls === 1) {

    const error = new Error(
     'statement timeout'
    );

    error.code = '57014';

    throw error;

   }

   return authorizedDatabaseResponse();

  }

 });

 const first = await f.inspect();

 assert.equal(first.status, 'DATABASE_TIMEOUT');

 assert.equal(f.calls.request.length, 0);

 const second = await f.inspect();

 assert.equal(second.status, 'PENDING');

 assert.equal(second.sourceId, '42');

 assert.equal(f.calls.request.length, 1);

 assert.equal(f.databaseCalls.length, 2);

});

test('disabled rendering and static pages avoid real authorization queries', async () => {

 const disabled = realAuthorizationFixture({

  env: {

   EVENT_DYNAMIC_RENDER_ENABLED: 'false'

  },

  handler: () => {

   assert.fail('Unexpected database query');

  }

 });

 const disabledResult = await disabled.inspect();

 assert.equal(disabledResult.status, 'DISABLED');

 assert.equal(disabled.databaseCalls.length, 0);

 assert.equal(disabled.calls.request.length, 0);

 const staticPage = realAuthorizationFixture({

  handler: () => {

   assert.fail('Unexpected database query');

  }

 });

 const staticResult = await staticPage.inspect({

  html: STATIC_HTML,

  eventCount: 1

 });

 assert.equal(staticResult.status, 'NOT_DYNAMIC');

 assert.equal(staticPage.databaseCalls.length, 0);

 assert.equal(staticPage.calls.request.length, 0);

});
// V3.4.4G.6G.3F.5
// Authorization of completed HTML-only jobs.

for (const status of [
 'SOURCE_DISABLED',
 'SOURCE_NOT_REGISTERED',
 'DATABASE_UNAVAILABLE',
 'DATABASE_TIMEOUT',
 'SOURCE_ID_MISMATCH',
 'SOURCE_DOMAIN_MISMATCH',
 'AUTHORIZATION_URL_MISMATCH'
]) {

 test('protects HTML-only job: ' + status, async () => {

  let calls = 0;

  const f = fixture({

   authorization: {

    async authorize(url) {

     calls++;

     const permission = {
      authorized: true,
      status: 'AUTHORIZED',
      sourceId: '42',
      hostname: HOST,
      navigationUrl: url
     };

     if (calls === 1) {
      return permission;
     }

     if (status === 'SOURCE_ID_MISMATCH') {
      return {
       ...permission,
       sourceId: '43'
      };
     }

     if (status === 'SOURCE_DOMAIN_MISMATCH') {
      return {
       ...permission,
       hostname: 'example.org'
      };
     }

     if (status === 'AUTHORIZATION_URL_MISMATCH') {
      return {
       ...permission,
       navigationUrl:
        'https://' + HOST + '/different/'
      };
     }

     return {
      ...permission,
      authorized: false,
      status
     };

    }

   },

   job: {
    status: 'COMPLETED',
    html: '<html>Rendered events</html>',
    apiCandidates: []
   }

  });

  const result = await f.inspect();

  assert.equal(calls, 2);
  assert.equal(result.status, status);
  assert.equal(result.dynamic, true);
  assert.equal(result.html, null);
  assert.equal(result.sourceId, null);
  assert.equal(result.jobId, null);
  assert.deepEqual(result.apiCandidates, []);
  assert.equal(result.apiRecovery, undefined);
  assert.equal(f.calls.request.length, 1);

 });

}

test('authorized HTML-only job requires exactly two authorizations', async () => {

 const html = '<html>Rendered events</html>';

 const f = fixture({

  job: {
   status: 'COMPLETED',
   html,
   apiCandidates: []
  }

 });

 const result = await f.inspect();

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.html, html);
 assert.equal(result.sourceId, '42');
 assert.equal(result.jobId, 'a'.repeat(64));
 assert.deepEqual(result.apiCandidates, []);
 assert.equal(result.apiRecovery, undefined);

 assert.deepEqual(
  f.calls.authorization,
  [URL, URL]
 );

 assert.deepEqual(
  f.calls.request,
  [URL]
 );

});
