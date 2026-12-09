
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 createDynamicRenderQueue,
 serializeCandidates,
 decodeRenderJob
} from '../services/eventi/event-dynamic-render-queue.service.js';

const candidate = {
 url: 'https://example.com/events?app_code=78887',
 path: ['data'],
 sampleCount: 20,
 score: 0.95,
 imageCoverage: 0.8,

 fieldMapping: {
  arrayPath: ['data'],
  fields: {
   externalId: ['id'],
   title: ['nome'],
   start: ['inizio'],
   end: ['fine'],
   city: ['sede', 'citta']
  }
 },

 imageMapping: {
  paths: [
   ['card_images'],
   ['hero_images']
  ]
 },

 mappingConfidence: {
  title: 1,
  start: 1,
  city: 0.8
 },

 paginationConfig: {
  mode: 'unverified'
 },

 requiresApproval: true
};

test('preserves advanced field mapping', () => {
 const [result] = JSON.parse(
  serializeCandidates([candidate])
 );

 assert.deepEqual(
  result.fieldMapping,
  candidate.fieldMapping
 );
});

test('preserves image mapping', () => {
 const [result] = JSON.parse(
  serializeCandidates([candidate])
 );

 assert.deepEqual(
  result.imageMapping,
  candidate.imageMapping
 );
});

test('preserves mapping confidence', () => {
 const [result] = JSON.parse(
  serializeCandidates([candidate])
 );

 assert.deepEqual(
  result.mappingConfidence,
  candidate.mappingConfidence
 );
});

test('preserves unverified pagination', () => {
 const [result] = JSON.parse(
  serializeCandidates([candidate])
 );

 assert.deepEqual(
  result.paginationConfig,
  { mode: 'unverified' }
 );
});

test('preserves root array paths', () => {
 const root = {
  ...candidate,
  path: [],
  fieldMapping: {
   ...candidate.fieldMapping,
   arrayPath: []
  }
 };

 const [result] = JSON.parse(
  serializeCandidates([root])
 );

 assert.deepEqual(result.path, []);
 assert.deepEqual(
  result.fieldMapping.arrayPath,
  []
 );
});

test('preserves empty image mapping', () => {
 const [result] = JSON.parse(
  serializeCandidates([{
   ...candidate,
   imageMapping: { paths: [] }
  }])
 );

 assert.deepEqual(
  result.imageMapping.paths,
  []
 );
});

test('supports generalized territorial parameters', () => {
 const [result] = JSON.parse(
  serializeCandidates([{
   ...candidate,
   url: 'https://example.com/events?city=Lecce&region=Puglia&category=Musica'
  }])
 );

 assert.deepEqual(
  result.parameters,
  ['category', 'city', 'region']
 );
});

test('supports generalized pagination aliases', () => {
 const [result] = JSON.parse(
  serializeCandidates([{
   ...candidate,
   url: 'https://example.com/events?pageNumber=2&pageSize=50'
  }])
 );

 assert.deepEqual(
  result.parameters,
  ['pageNumber', 'pageSize']
 );
});

test('rejects duplicate parameters', () => {
 assert.throws(
  () => serializeCandidates([{
   ...candidate,
   url: candidate.url + '&app_code=78886'
  }]),
  /RENDER_CANDIDATES_INVALID/
 );
});

test('rejects opaque cursors', () => {
 for (const key of [
  'cursor',
  'page_token',
  'pageToken'
 ]) {
  assert.throws(
   () => serializeCandidates([{
    ...candidate,
    url: candidate.url + '&' + key + '=abc123'
   }]),
   /RENDER_CANDIDATES_INVALID/
  );
 }
});

test('rejects unsafe metadata paths', () => {
 assert.throws(
  () => serializeCandidates([{
   ...candidate,
   path: ['__proto__']
  }]),
  /RENDER_CANDIDATES_INVALID/
 );
});

test('rejects inconsistent field mapping', () => {
 assert.throws(
  () => serializeCandidates([{
   ...candidate,
   fieldMapping: {
    ...candidate.fieldMapping,
    arrayPath: ['other']
   }
  }]),
  /RENDER_CANDIDATES_INVALID/
 );
});

test('rejects invalid mapping confidence', () => {
 assert.throws(
  () => serializeCandidates([{
   ...candidate,
   mappingConfidence: {
    title: 1.5
   }
  }]),
  /RENDER_CANDIDATES_INVALID/
 );
});

test('rejects unauthorized verified pagination', () => {
 assert.throws(
  () => serializeCandidates([{
   ...candidate,
   paginationConfig: {
    mode: 'page'
   }
  }]),
  /RENDER_CANDIDATES_INVALID/
 );
});

test('strips raw responses and forces approval', () => {
 const [result] = JSON.parse(
  serializeCandidates([{
   ...candidate,
   requiresApproval: false,
   body: 'private',
   headers: {
    authorization: 'secret'
   },
   cookies: ['private-cookie']
  }])
 );

 assert.equal(result.requiresApproval, true);
 assert.equal(result.body, undefined);
 assert.equal(result.headers, undefined);
 assert.equal(result.cookies, undefined);
});

test('decodes advanced metadata from JSON string', () => {
 const json = serializeCandidates([candidate]);

 const result = decodeRenderJob(
  JSON.stringify({
   id: 'test',
   state: 'COMPLETED',
   apiCandidatesJson: json
  })
 );

 assert.deepEqual(
  result.apiCandidates,
  JSON.parse(json)
 );

 assert.equal(
  result.apiCandidatesJson,
  undefined
 );
});

test('decodes legacy candidate records', () => {
 const legacy = {
  url: candidate.url,
  path: ['data'],
  sampleCount: 2,
  score: 1,
  imageCoverage: 0.5
 };

 const result = decodeRenderJob(
  JSON.stringify({
   id: 'legacy',
   apiCandidates: [legacy]
  })
 );

 assert.deepEqual(
  result.apiCandidates[0].path,
  ['data']
 );

 assert.equal(
  result.apiCandidates[0].requiresApproval,
  true
 );
});

test('recovers legacy empty root path', () => {
 const result = decodeRenderJob(
  JSON.stringify({
   apiCandidates: [{
    url: candidate.url,
    path: {},
    sampleCount: 2,
    score: 1,
    imageCoverage: 0
   }]
  })
 );

 assert.deepEqual(
  result.apiCandidates[0].path,
  []
 );
});

test('recovers legacy empty candidate array', () => {
 const result = decodeRenderJob(
  JSON.stringify({
   apiCandidates: {}
  })
 );

 assert.deepEqual(
  result.apiCandidates,
  []
 );
});

test('rejects corrupted stored metadata', () => {
 assert.throws(
  () => decodeRenderJob(
   JSON.stringify({
    apiCandidatesJson: '{invalid'
   })
  )
 );
});

test('rejects oversized stored metadata', () => {
 assert.throws(
  () => decodeRenderJob(
   JSON.stringify({
    apiCandidatesJson: 'x'.repeat(65537)
   })
  ),
  /RENDER_CANDIDATES_INVALID/
 );
});

test('enforces total serialized metadata budget', () => {
 const longPath = Array(12).fill(
  'x'.repeat(80)
 );

 const large = {
  ...candidate,
  imageMapping: {
   paths: Array.from(
    { length: 12 },
    (_, i) => [
     'image' + i,
     ...longPath.slice(1)
    ]
   )
  }
 };

 assert.throws(
  () => serializeCandidates(
   Array(30).fill(large)
  ),
  /RENDER_CANDIDATES_TOO_LARGE/
 );
});

test('revalidates stored candidate URLs', () => {
 assert.throws(
  () => decodeRenderJob(
   JSON.stringify({
    apiCandidatesJson: JSON.stringify([{
     ...candidate,
     url: candidate.url + '&token=secret'
    }])
   })
  ),
  /RENDER_CANDIDATES_INVALID/
 );
});

test('queue complete transfers and restores advanced metadata', async () => {
 let args;

 const redis = {
  eval: async (script, options) => {
   args = options.arguments;

   return JSON.stringify({
    id: 'test',
    state: 'COMPLETED',
    apiCandidatesJson: args[4]
   });
  }
 };

 const queue = createDynamicRenderQueue(
  redis,
  { enabled: true }
 );

 const result = await queue.complete(
  'test',
  'lease-token',
  '<html></html>',
  [candidate]
 );

 assert.deepEqual(
  result.apiCandidates[0].fieldMapping,
  candidate.fieldMapping
 );

 assert.deepEqual(
  result.apiCandidates[0].imageMapping,
  candidate.imageMapping
 );

 assert.equal(
  result.apiCandidatesJson,
  undefined
 );
});

test('preserves jobs without API metadata', () => {
 const job = {
  id: 'test',
  state: 'PENDING'
 };

 assert.deepEqual(
  decodeRenderJob(JSON.stringify(job)),
  job
 );

 assert.equal(
  decodeRenderJob('null'),
  null
 );
});
