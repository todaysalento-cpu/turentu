
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 estraiEventiFonteWeb,
 discoverEventSources
} from '../services/eventi/sources/event-source-discovery.js';

const HOST = 'regione.puglia.it';
const BASE = `https://${HOST}`;

const SHELL =
 '<html><body><div id="app"></div>' +
 '<script src="/app.js"></script></body></html>';

const EMPTY =
 '<html><body>Calendario culturale</body></html>';

function bytes(value) {
 return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function candidate(id = 1, overrides = {}) {

 return {
  url: `${BASE}/api/eventi?app_code=${78800 + id}`,
  sourceId: '42',
  sourceHostname: HOST,
  sampleCount: 15,
  score: 0.85,
  imageCoverage: 0.8,
  path: ['data'],
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    externalId: ['id'],
    title: ['nome'],
    start: ['inizio']
   }
  },
  imageMapping: {
   paths: [['card_images']]
  },
  paginationConfig: {
   mode: 'unverified'
  },
  requiresApproval: true,
  ...overrides
 };

}

function largeCandidate(id) {

 const path = Array.from(
  {length: 12},
  (_, index) => 'field_' + index + '_' + 'x'.repeat(65)
 );

 return candidate(id, {
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    externalId: path,
    title: path,
    start: path,
    end: path,
    venue: path,
    city: path,
    address: path,
    latitude: path,
    longitude: path,
    description: path,
    category: path
   }
  }
 });

}

function inspection(items, extra = {}) {

 return {
  dynamic: true,
  status: 'COMPLETED',
  score: 85,
  reasons: [],
  jobId: 'a'.repeat(64),
  sourceId: '42',
  html: EMPTY,
  apiCandidates: items,
  apiRecovery: {
   status: 'COMPLETED',
   diagnostics: {}
  },
  ...extra
 };

}

async function run(batches, options = {}) {

 const urls = batches.map(
  (_, index) => `${BASE}/calendario/#comune-${index + 1}`
 );

 let calls = 0;

 const result = await estraiEventiFonteWeb(
  HOST,
  urls,
  {
   network: () => ({
    async readPage() {
     return SHELL;
    }
   }),
   dynamicEnqueue: {
    async inspect() {
     return batches[calls++] ?? inspection([]);
    }
   },
   includeApiCandidates: true,
   ...options
  }
 );

 return result;

}

test('collects authorized API candidates', async () => {

 const r = await run([
  inspection([candidate()])
 ]);

 assert.equal(r.apiCandidates.length, 1);
 assert.equal(r.apiCandidates[0].sourceId, '42');
 assert.equal(r.apiCandidates[0].sourceHostname, HOST);
 assert.equal(r.apiCandidates[0].requiresApproval, true);

});

test('deduplicates profiles across different jobs', async () => {

 const r = await run([
  inspection([candidate()]),
  inspection([candidate()])
 ]);

 assert.equal(r.apiCandidates.length, 1);
 assert.equal(r.apiDiagnostics.reviewProfiles, 0);

});

test('retains higher quality candidate across jobs', async () => {

 const r = await run([
  inspection([candidate(1, {score: 0.65})]),
  inspection([candidate(1, {score: 0.99})])
 ]);

 assert.equal(r.apiCandidates.length, 1);
 assert.equal(r.apiCandidates[0].score, 0.99);

});

test('detects conflicting mappings across jobs', async () => {

 const first = candidate();

 const second = candidate(1, {
  score: 0.99,
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    externalId: ['id'],
    title: ['titolo'],
    start: ['inizio']
   }
  }
 });

 const r = await run([
  inspection([first]),
  inspection([second])
 ]);

 assert.equal(r.apiCandidates.length, 1);
 assert.equal(r.apiCandidates[0].requiresReview, true);
 assert.equal(r.apiDiagnostics.reviewProfiles, 1);
 assert.ok(r.apiDiagnostics.conflictObservations > 0);

 assert.deepEqual(
  r.apiCandidates[0].fieldMapping.fields.title,
  ['titolo']
 );

});

test('preserves review flag after repeated observations', async () => {

 const first = candidate();

 const second = candidate(1, {
  score: 0.99,
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    externalId: ['id'],
    title: ['titolo'],
    start: ['inizio']
   }
  }
 });

 const r = await run([
  inspection([first]),
  inspection([second]),
  inspection([second])
 ]);

 assert.equal(r.apiCandidates.length, 1);
 assert.equal(r.apiCandidates[0].requiresReview, true);

});

test('preserves conflict reported by authorization layer', async () => {

 const r = await run([
  inspection([candidate()], {
   apiRecovery: {
    status: 'COMPLETED',
    diagnostics: {
     profileConflicts: [{
      profileUrl: `${BASE}/api/eventi?app_code=78801`,
      distinctMappings: 2,
      requiresReview: true
     }]
    }
   }
  })
 ]);

 assert.equal(r.apiCandidates[0].requiresReview, true);

});

test('keeps distinct territorial profiles', async () => {

 const r = await run([
  inspection([candidate(1)]),
  inspection([candidate(2)])
 ]);

 assert.equal(r.apiCandidates.length, 2);

});

test('enforces source profile limit across jobs', async () => {

 const r = await run([
  inspection(Array.from(
   {length: 30},
   (_, i) => candidate(i + 1)
  )),
  inspection(Array.from(
   {length: 30},
   (_, i) => candidate(i + 31)
  ))
 ]);

 assert.equal(r.apiCandidates.length, 30);
 assert.ok(r.apiDiagnostics.sourceBudgetExcluded > 0);

});

test('allows better new profiles to replace saturated source', async () => {

 const r = await run([
  inspection(Array.from(
   {length: 30},
   (_, i) => candidate(i + 1, {score: 0.65})
  )),
  inspection([
   candidate(99, {score: 0.99})
  ])
 ]);

 assert.equal(r.apiCandidates.length, 30);

 assert.ok(r.apiCandidates.some(
  item => item.score === 0.99
 ));

});

test('enforces source byte budget including association', async () => {

 const r = await run([
  inspection(Array.from(
   {length: 30},
   (_, i) => largeCandidate(i + 1)
  )),
  inspection(Array.from(
   {length: 30},
   (_, i) => largeCandidate(i + 31)
  ))
 ]);

 assert.ok(r.apiCandidates.length > 0);
 assert.ok(r.apiCandidates.length < 30);
 assert.ok(bytes(r.apiCandidates) <= 65536);

 assert.equal(
  r.apiDiagnostics.retainedBytes,
  bytes(r.apiCandidates)
 );

});

test('rejects candidates with incorrect source association', async () => {

 const r = await run([
  inspection([
   candidate(1, {sourceId: '99'}),
   candidate(2, {sourceHostname: 'example.org'}),
   candidate(3, {requiresApproval: false})
  ])
 ]);

 assert.equal(r.apiCandidates.length, 0);

});

test('rejects candidates from incomplete recovery', async () => {

 const r = await run([
  inspection([candidate()], {
   apiRecovery: {
    status: 'AUTHORIZATION_FAILED'
   }
  })
 ]);

 assert.equal(r.apiCandidates.length, 0);

});

test('does not expose API metadata by default', async () => {

 const r = await run([
  inspection([candidate()])
 ], {
  includeApiCandidates: false
 });

 assert.equal(Object.hasOwn(r, 'apiCandidates'), false);
 assert.equal(Object.hasOwn(r, 'apiDiagnostics'), false);

});

test('reports exact retained profile count and bytes', async () => {

 const r = await run([
  inspection([candidate(1), candidate(2)])
 ]);

 assert.equal(
  r.apiDiagnostics.retainedProfiles,
  r.apiCandidates.length
 );

 assert.equal(
  r.apiDiagnostics.retainedBytes,
  bytes(r.apiCandidates)
 );

});

async function globalRun({
 large = false,
 includeApiCandidates = true
} = {}) {

 const hosts = Array.from(
  {length: 8},
  (_, i) => `source${i + 1}.example.org`
 );

 const results = hosts.map(host => ({
  url: `https://${host}/calendario`,
  title: 'Calendario eventi Lecce',
  description: 'Concerti e manifestazioni Lecce'
 }));

 return discoverEventSources('eventi Lecce', {
  key: 'test-key',

  db: {
   async query() {
    return {rows: []};
   }
  },

  fetchWeb: async () => ({
   ok: true,
   async json() {
    return {web: {results}};
   }
  }),

  network: () => ({
   async readPage() {
    return SHELL;
   }
  }),

  dynamicEnqueue: {
   async inspect({url}) {

    const host = new URL(url).hostname;
    const sourceId = String(hosts.indexOf(host) + 1);

    const items = Array.from(
     {length: 30},
     (_, i) => ({
      ...(large ? largeCandidate(i + 1) : candidate(i + 1)),
      url: `https://${host}/api/eventi?app_code=${78800 + i}`,
      sourceId,
      sourceHostname: host
     })
    );

    const rendered = `<html><body>
     <script type="application/ld+json">
     ${JSON.stringify({
      '@type': 'Event',
      name: 'Concerto Lecce',
      startDate: '2099-12-20T21:00:00',
      url: `https://${host}/eventi/concerto`
     })}
     </script></body></html>`;

    return inspection(items, {
     sourceId,
     html: rendered
    });

   }
  },

  budget: {
   maxDomains: 8,
   maxAnalyzed: 8,
   maxRequests: 1,
   maxPages: 1
  },

  includeApiCandidates

 });

}

test('enforces shared profile budget across concurrent sources', async () => {

 const sources = await globalRun();

 assert.equal(sources.length, 8);

 const count = sources.reduce(
  (sum, source) => sum + source.apiCandidates.length,
  0
 );

 assert.equal(count, 120);

 assert.ok(sources.every(
  source => source.apiCandidates.length <= 30
 ));

 assert.ok(sources.some(
  source => source.apiDiagnostics.rejectedUpdates > 0
 ));

});

test('enforces shared serialized byte budget across sources', async () => {

 const sources = await globalRun({large: true});

 const groups = sources
  .map(source => source.apiCandidates)
  .filter(items => items.length);

 assert.ok(groups.length > 0);
 assert.ok(bytes(groups) <= 262144);

 assert.ok(groups.every(
  items => bytes(items) <= 65536
 ));

});

test('HTML extraction continues after global budget exhaustion', async () => {

 const sources = await globalRun();

 const exhausted = sources.filter(
  source => source.apiDiagnostics.rejectedUpdates > 0
 );

 assert.ok(exhausted.length > 0);

 assert.ok(exhausted.every(
  source => source.schede.length > 0
 ));

});

test('global discovery does not expose disabled API metadata', async () => {

 const sources = await globalRun({
  includeApiCandidates: false
 });

 assert.equal(sources.length, 8);

 assert.ok(sources.every(source =>
  !Object.hasOwn(source, 'apiCandidates') &&
  !Object.hasOwn(source, 'apiDiagnostics')
 ));

});
