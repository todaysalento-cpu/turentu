
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 recoverApiCandidates
} from '../services/eventi/event-api-candidate-recovery.service.js';

const HOST = 'regione.puglia.it';

const ENDPOINT =
 'https://regione.puglia.it/seguilestelle/api/eventi';

const options = {
 allowedHosts: [HOST]
};

function candidate(overrides = {}) {

 return {
  url: ENDPOINT + '?app_code=78887&page=2',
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
  imageMapping: {
   paths: [['card_images']]
  },
  mappingConfidence: {
   title: 1,
   start: 0.95
  },
  paginationConfig: {
   mode: 'unverified'
  },
  requiresApproval: true,
  ...overrides
 };

}

function recover(items) {
 return recoverApiCandidates(items, options);
}

test('accepts valid candidate', () => {

 const result = recover([candidate()]);

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.candidates.length, 1);
 assert.equal(result.diagnostics.accepted, 1);
 assert.equal(result.diagnostics.rejected, 0);

});

test('preserves territorial parameter', () => {

 const result = recover([candidate()]);
 const item = result.candidates[0];

 assert.equal(item.queryParams.app_code, '78887');

 assert.equal(
  item.profileUrl,
  ENDPOINT + '?app_code=78887'
 );

});

test('removes pagination from profile identity', () => {

 const item = recover([candidate()]).candidates[0];

 assert.equal(item.queryParams.page, undefined);

 assert.equal(
  new URL(item.url).searchParams.get('page'),
  '2'
 );

});

test('preserves endpoint URL', () => {

 assert.equal(
  recover([candidate()]).candidates[0].endpointUrl,
  ENDPOINT
 );

});

test('preserves field mapping', () => {

 const input = candidate();
 const item = recover([input]).candidates[0];

 assert.deepEqual(
  item.fieldMapping,
  input.fieldMapping
 );

});

test('preserves image mapping', () => {

 const input = candidate();

 assert.deepEqual(
  recover([input]).candidates[0].imageMapping,
  input.imageMapping
 );

});

test('preserves mapping confidence', () => {

 const input = candidate();

 assert.deepEqual(
  recover([input]).candidates[0].mappingConfidence,
  input.mappingConfidence
 );

});

test('forces manual approval', () => {

 const item = recover([
  candidate({
   requiresApproval: false,
   approved: true,
   status: 'APPROVED'
  })
 ]).candidates[0];

 assert.equal(item.requiresApproval, true);
 assert.equal(item.approved, undefined);
 assert.equal(item.status, undefined);

});

test('does not expose raw response', () => {

 const item = recover([
  candidate({
   body: 'PRIVATE_RESPONSE',
   rawJson: { private: true },
   headers: { authorization: 'PRIVATE_TOKEN' }
  })
 ]).candidates[0];

 assert.equal(item.body, undefined);
 assert.equal(item.rawJson, undefined);
 assert.equal(item.headers, undefined);

 assert.equal(
  JSON.stringify(item).includes('PRIVATE_'),
  false
 );

});

test('forces unverified pagination', () => {

 const item = recover([
  candidate({ paginationConfig: undefined })
 ]).candidates[0];

 assert.deepEqual(
  item.paginationConfig,
  { mode: 'unverified' }
 );

});

const rejectedCases = [

 ['null candidate', null, 'INVALID_CANDIDATE'],

 ['array candidate', [], 'INVALID_CANDIDATE'],

 ['string candidate', 'event', 'INVALID_CANDIDATE'],

 ['missing URL',
  candidate({ url: undefined }),
  'INVALID_URL'],

 ['empty URL',
  candidate({ url: '' }),
  'INVALID_URL'],

 ['oversized URL',
  candidate({ url: ENDPOINT + 'a'.repeat(2048) }),
  'INVALID_URL'],

 ['HTTP endpoint',
  candidate({ url: 'http://' + HOST + '/api/eventi' }),
  'URL_VALIDATION_FAILED'],

 ['unapproved hostname',
  candidate({ url: 'https://example.com/api/eventi' }),
  'URL_VALIDATION_FAILED'],

 ['unapproved subdomain',
  candidate({ url: 'https://api.' + HOST + '/eventi' }),
  'URL_VALIDATION_FAILED'],

 ['URL credentials',
  candidate({ url: 'https://user:pass@' + HOST + '/api/eventi' }),
  'URL_VALIDATION_FAILED'],

 ['URL fragment',
  candidate({ url: ENDPOINT + '#events' }),
  'URL_VALIDATION_FAILED'],

 ['sensitive query parameter',
  candidate({ url: ENDPOINT + '?token=private' }),
  'URL_VALIDATION_FAILED'],

 ['unknown query parameter',
  candidate({ url: ENDPOINT + '?unknown=1' }),
  'URL_VALIDATION_FAILED'],

 ['duplicate query parameter',
  candidate({ url: ENDPOINT + '?page=1&page=2' }),
  'URL_VALIDATION_FAILED'],

 ['opaque cursor',
  candidate({ url: ENDPOINT + '?cursor=abc123' }),
  'URL_VALIDATION_FAILED'],

 ['zero sample count',
  candidate({ sampleCount: 0 }),
  'INVALID_SAMPLE_COUNT'],

 ['excessive sample count',
  candidate({ sampleCount: 31 }),
  'INVALID_SAMPLE_COUNT'],

 ['fractional sample count',
  candidate({ sampleCount: 1.5 }),
  'INVALID_SAMPLE_COUNT'],

 ['low score',
  candidate({ score: 0.59 }),
  'INVALID_SCORE'],

 ['score above one',
  candidate({ score: 1.01 }),
  'INVALID_SCORE'],

 ['non-numeric score',
  candidate({ score: '0.95' }),
  'INVALID_SCORE'],

 ['NaN score',
  candidate({ score: NaN }),
  'INVALID_SCORE'],

 ['negative image coverage',
  candidate({ imageCoverage: -0.1 }),
  'INVALID_IMAGE_COVERAGE'],

 ['image coverage above one',
  candidate({ imageCoverage: 1.1 }),
  'INVALID_IMAGE_COVERAGE'],

 ['missing metadata path',
  candidate({ path: undefined }),
  'INVALID_METADATA'],

 ['unsafe metadata path',
  candidate({ path: ['__proto__'] }),
  'INVALID_METADATA'],

 ['mismatched mapping path',
  candidate({ path: ['events'] }),
  'INVALID_METADATA'],

 ['invalid field mapping',
  candidate({ fieldMapping: {} }),
  'INVALID_METADATA'],

 ['invalid image mapping',
  candidate({ imageMapping: { paths: [['constructor']] } }),
  'INVALID_METADATA'],

 ['invalid confidence',
  candidate({ mappingConfidence: { title: 2 } }),
  'INVALID_METADATA'],

 ['verified pagination supplied by worker',
  candidate({ paginationConfig: { mode: 'page' } }),
  'INVALID_METADATA']

];

for (const [name, input, reason] of rejectedCases) {

 test('rejects ' + name, () => {

  const result = recover([input]);

  assert.equal(result.candidates.length, 0);
  assert.equal(result.diagnostics.rejected, 1);
  assert.equal(result.diagnostics.reasons[reason], 1);

 });

}

test('rejects non-array input', () => {

 const result = recover({});

 assert.equal(result.status, 'INVALID_CANDIDATES');
 assert.equal(result.candidates.length, 0);

});

test('accepts empty candidate array', () => {

 const result = recover([]);

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.diagnostics.received, 0);
 assert.equal(result.diagnostics.accepted, 0);

});

test('rejects all hosts by default', () => {

 const result = recoverApiCandidates([candidate()]);

 assert.equal(result.candidates.length, 0);

});

test('accepts minimum score boundary', () => {

 const result = recover([
  candidate({ score: 0.6 })
 ]);

 assert.equal(result.candidates.length, 1);

});

test('accepts maximum sample count', () => {

 const result = recover([
  candidate({ sampleCount: 30 })
 ]);

 assert.equal(result.candidates.length, 1);

});

test('limits processing to 30 candidates', () => {

 const result = recover(
  Array.from({ length: 40 }, () => candidate())
 );

 assert.equal(result.diagnostics.received, 40);
 assert.equal(result.diagnostics.accepted, 30);
 assert.equal(result.diagnostics.ignored, 10);

});

test('continues after invalid candidate', () => {

 const result = recover([
  null,
  candidate(),
  candidate({ score: 0.1 })
 ]);

 assert.equal(result.diagnostics.received, 3);
 assert.equal(result.diagnostics.accepted, 1);
 assert.equal(result.diagnostics.rejected, 2);

});

test('preserves distinct territorial profiles', () => {

 const result = recover([
  candidate(),
  candidate({
   url: ENDPOINT + '?app_code=78886'
  })
 ]);

 assert.equal(result.candidates.length, 2);

 assert.notEqual(
  result.candidates[0].profileUrl,
  result.candidates[1].profileUrl
 );

});

test('enforces total metadata byte budget', () => {

 const longPath = Array.from(
  { length: 12 },
  (_, i) => 'x'.repeat(78) + String(i).padStart(2, '0')
 );

 const largeCandidate = candidate({
  imageMapping: {
   paths: Array.from(
    { length: 12 },
    (_, i) => [...longPath.slice(0, 11), 'image_' + i]
   )
  }
 });

 const result = recover(
  Array.from({ length: 30 }, () => largeCandidate)
 );

 assert.ok(result.diagnostics.accepted > 0);
 assert.ok(result.diagnostics.rejected > 0);

 assert.ok(
  result.diagnostics.reasons.METADATA_BUDGET_EXHAUSTED > 0
 );

 assert.ok(
  Buffer.byteLength(JSON.stringify(result.candidates))
   <= 64 * 1024
 );

});

test('reports accurate serialized metadata bytes', () => {

 const result = recover([candidate(), candidate()]);

 assert.equal(
  result.diagnostics.bytes,
  Buffer.byteLength(JSON.stringify(result.candidates))
 );

});

test('does not mutate original candidate', () => {

 const input = candidate();
 const original = structuredClone(input);

 recover([input]);

 assert.deepEqual(input, original);

});
