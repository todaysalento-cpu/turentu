
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 createApiCandidateAuthorization
} from '../services/eventi/event-api-candidate-authorization.service.js';

const HOST = 'regione.puglia.it';

const PAGE =
 'https://regione.puglia.it/seguilestelle/#comune-8';

const API =
 'https://regione.puglia.it/seguilestelle/api/eventi';

function candidate(overrides = {}) {
 return {
  url: API + '?app_code=78887&page=1',
  sampleCount: 15,
  score: 0.95,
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
  ...overrides
 };
}

function source(overrides = {}) {
 return {
  id: '42',
  dominio: HOST,
  discovery_abilitata: true,
  permission_enabled: true,
  ...overrides
 };
}

function setup({
 rows = [source()],
 dbError = false,
 allowedHosts = [HOST],
 authorization
} = {}) {

 const calls = [];

 const db = {
  async query(sql, params) {
   calls.push({ sql, params });

   if (dbError) {
    throw new Error('PRIVATE_DATABASE_ERROR');
   }

   return { rows };
  }
 };

 const service = createApiCandidateAuthorization({
  db,
  allowedHosts,
  authorization
 });

 function recover(overrides = {}) {
  return service.recover({
   navigationUrl: PAGE,
   sourceId: '42',
   candidates: [candidate()],
   ...overrides
  });
 }

 return { recover, calls, service };
}

test('associates candidate with authorized source', async () => {
 const result = await setup().recover();

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.sourceId, '42');
 assert.equal(result.hostname, HOST);
 assert.equal(result.candidates.length, 1);
 assert.equal(result.candidates[0].sourceId, '42');
 assert.equal(result.candidates[0].sourceHostname, HOST);
});

test('rechecks source authorization in database', async () => {
 const { recover, calls } = setup();

 await recover();

 assert.equal(calls.length, 1);
 assert.deepEqual(calls[0].params, [HOST]);
});

test('rejects unregistered source', async () => {
 const result = await setup({ rows: [] }).recover();

 assert.equal(result.status, 'SOURCE_NOT_REGISTERED');
 assert.equal(result.candidates.length, 0);
});

test('rejects disabled source', async () => {
 const result = await setup({
  rows: [source({
 discovery_abilitata: false,
 permission_enabled: false
})]
 }).recover();

 assert.equal(result.status, 'SOURCE_DISABLED');
 assert.equal(result.candidates.length, 0);
});

test('rejects changed source identifier', async () => {
 const result = await setup({
  rows: [source({ id: '43' })]
 }).recover();

 assert.equal(result.status, 'SOURCE_ID_MISMATCH');
 assert.equal(result.candidates.length, 0);
});

test('rejects mismatched database hostname', async () => {
 const result = await setup({
  rows: [source({ dominio: 'example.com' })]
 }).recover();

 assert.equal(result.status, 'SOURCE_DOMAIN_MISMATCH');
});

test('rejects invalid database source identifier', async () => {
 const result = await setup({
  rows: [source({ id: '0' })]
 }).recover();

 assert.equal(result.status, 'SOURCE_ID_INVALID');
});

test('rejects unavailable database', async () => {
 const result = await setup({
  dbError: true
 }).recover();

 assert.equal(result.status, 'DATABASE_UNAVAILABLE');
 assert.equal(result.candidates.length, 0);

 assert.equal(
  JSON.stringify(result).includes('PRIVATE_DATABASE_ERROR'),
  false
 );
});

test('rejects unauthorized navigation hostname', async () => {
 const { recover, calls } = setup();

 const result = await recover({
  navigationUrl: 'https://example.com/eventi'
 });

 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(calls.length, 0);
});

test('rejects empty hostname allowlist', async () => {
 const result = await setup({
  allowedHosts: []
 }).recover();

 assert.equal(result.status, 'URL_NOT_ALLOWED');
});

test('rejects invalid source identifiers', async () => {
 const { recover, calls } = setup();

 for (const sourceId of [null, 42, '', '0', '-1', 'abc']) {
  const result = await recover({ sourceId });

  assert.equal(result.status, 'SOURCE_ID_INVALID');
 }

 assert.equal(calls.length, 0);
});

test('rejects API from external hostname', async () => {
 const result = await setup().recover({
  candidates: [
   candidate({
    url: 'https://example.com/api/eventi'
   })
  ]
 });

 assert.equal(result.candidates.length, 0);
 assert.equal(result.diagnostics.rejected, 1);
});

test('rejects API from external allowed hostname', async () => {
 const result = await setup({
  allowedHosts: [HOST, 'example.com']
 }).recover({
  candidates: [
   candidate({
    url: 'https://example.com/api/eventi'
   })
  ]
 });

 assert.equal(result.candidates.length, 0);
});

test('preserves valid candidates beside rejected candidates', async () => {
 const result = await setup().recover({
  candidates: [
   candidate(),
   candidate({
    url: 'https://example.com/api/eventi'
   })
  ]
 });

 assert.equal(result.candidates.length, 1);
 assert.equal(result.diagnostics.rejected, 1);
});

test('deduplicates pagination before association', async () => {
 const result = await setup().recover({
  candidates: [
   candidate(),
   candidate({
    url: API + '?app_code=78887&page=2'
   })
  ]
 });

 assert.equal(result.candidates.length, 1);
 assert.equal(result.diagnostics.duplicates, 1);
 assert.equal(result.diagnostics.associated, 1);
});

test('preserves separate territorial configurations', async () => {
 const result = await setup().recover({
  candidates: [
   candidate(),
   candidate({
    url: API + '?app_code=78886'
   })
  ]
 });

 assert.equal(result.candidates.length, 2);

 assert.notEqual(
  result.candidates[0].profileUrl,
  result.candidates[1].profileUrl
 );
});

test('ignores forged candidate source identifiers', async () => {
 const result = await setup().recover({
  candidates: [
   candidate({
    sourceId: '999',
    sourceHostname: 'example.com'
   })
  ]
 });

 assert.equal(result.candidates[0].sourceId, '42');
 assert.equal(result.candidates[0].sourceHostname, HOST);
});

test('forces manual approval', async () => {
 const result = await setup().recover({
  candidates: [
   candidate({
    approved: true,
    requiresApproval: false
   })
  ]
 });

 assert.equal(result.candidates[0].requiresApproval, true);
 assert.equal(result.candidates[0].approved, undefined);
});

test('rejects mismatched authorized navigation URL', async () => {
 const result = await setup({
  authorization: {
   async authorize() {
    return {
     authorized: true,
     sourceId: '42',
     hostname: HOST,
     navigationUrl:
      'https://' + HOST + '/seguilestelle/#comune-7'
    };
   }
  }
 }).recover();

 assert.equal(result.status, 'SOURCE_URL_MISMATCH');
});

test('rejects mismatched authorized hostname', async () => {
 const result = await setup({
  authorization: {
   async authorize() {
    return {
     authorized: true,
     sourceId: '42',
     hostname: 'example.com',
     navigationUrl: PAGE
    };
   }
  }
 }).recover();

 assert.equal(result.status, 'SOURCE_DOMAIN_MISMATCH');
});

test('handles authorization exceptions safely', async () => {
 const result = await setup({
  authorization: {
   async authorize() {
    throw new Error('PRIVATE_ERROR');
   }
  }
 }).recover();

 assert.equal(result.status, 'AUTHORIZATION_FAILED');
 assert.equal(result.candidates.length, 0);

 assert.equal(
  JSON.stringify(result).includes('PRIVATE_ERROR'),
  false
 );
});

test('handles invalid authorization response', async () => {
 const result = await setup({
  authorization: {
   async authorize() {
    return null;
   }
  }
 }).recover();

 assert.equal(result.status, 'AUTHORIZATION_FAILED');
});

test('handles invalid candidate collection', async () => {
 const result = await setup().recover({
  candidates: null
 });

 assert.equal(result.status, 'INVALID_CANDIDATES');
 assert.equal(result.candidates.length, 0);
});

test('handles empty candidate collection', async () => {
 const result = await setup().recover({
  candidates: []
 });

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.candidates.length, 0);
 assert.equal(result.diagnostics.associated, 0);
});

test('reports accurate associated metadata bytes', async () => {
 const result = await setup().recover();

 assert.equal(
  result.diagnostics.associatedBytes,
  Buffer.byteLength(JSON.stringify(result.candidates))
 );
});

test('does not mutate original candidates', async () => {
 const items = [candidate()];
 const original = structuredClone(items);

 await setup().recover({ candidates: items });

 assert.deepEqual(items, original);
});
