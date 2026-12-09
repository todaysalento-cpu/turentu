
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 deduplicateApiCandidates
} from '../services/eventi/event-api-candidate-recovery.service.js';

const HOST = 'regione.puglia.it';

const ENDPOINT =
 'https://regione.puglia.it/seguilestelle/api/eventi';

function candidate(overrides = {}) {

 return {
  url: ENDPOINT + '?app_code=78887&page=1',
  sampleCount: 15,
  score: 0.9,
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
  requiresApproval: true,
  ...overrides
 };

}

function deduplicate(items) {

 return deduplicateApiCandidates(
  items,
  { allowedHosts: [HOST] }
 );

}

test('deduplicates identical candidates', () => {

 const result = deduplicate([
  candidate(),
  candidate(),
  candidate()
 ]);

 assert.equal(result.candidates.length, 1);
 assert.equal(result.diagnostics.duplicates, 2);
 assert.equal(result.diagnostics.uniqueProfiles, 1);

});

test('deduplicates different pagination pages', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   url: ENDPOINT + '?app_code=78887&page=2'
  }),
  candidate({
   url: ENDPOINT + '?app_code=78887&page=3'
  })
 ]);

 assert.equal(result.candidates.length, 1);
 assert.equal(result.diagnostics.duplicates, 2);

});

test('deduplicates different parameter order', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   url: ENDPOINT + '?page=1&app_code=78887'
  })
 ]);

 assert.equal(result.candidates.length, 1);

});

test('deduplicates offset pagination', () => {

 const result = deduplicate([
  candidate({
   url: ENDPOINT + '?app_code=78887&offset=0'
  }),
  candidate({
   url: ENDPOINT + '?app_code=78887&offset=20'
  })
 ]);

 assert.equal(result.candidates.length, 1);

});

test('preserves distinct territorial profiles', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   url: ENDPOINT + '?app_code=78886&page=1'
  })
 ]);

 assert.equal(result.candidates.length, 2);
 assert.equal(result.diagnostics.duplicates, 0);

});

test('preserves distinct category profiles', () => {

 const result = deduplicate([
  candidate({
   url: ENDPOINT + '?category_id=1'
  }),
  candidate({
   url: ENDPOINT + '?category_id=2'
  })
 ]);

 assert.equal(result.candidates.length, 2);

});

test('preserves distinct endpoints', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   url: 'https://' + HOST + '/api/manifestazioni'
  })
 ]);

 assert.equal(result.candidates.length, 2);

});

test('preserves persistent page size configuration', () => {

 const result = deduplicate([
  candidate({
   url: ENDPOINT + '?limit=20'
  }),
  candidate({
   url: ENDPOINT + '?limit=50'
  })
 ]);

 assert.equal(result.candidates.length, 2);

});

test('prefers candidate with field mapping', () => {

 const result = deduplicate([
  candidate({
   fieldMapping: undefined,
   score: 1
  }),
  candidate({
   score: 0.7
  })
 ]);

 assert.ok(result.candidates[0].fieldMapping);
 assert.equal(result.candidates[0].score, 0.7);

});

test('prefers mapping with external identifier', () => {

 const result = deduplicate([
  candidate({
   score: 1,
   fieldMapping: {
    arrayPath: ['data'],
    fields: {
     title: ['nome'],
     start: ['inizio']
    }
   }
  }),
  candidate({
   score: 0.7
  })
 ]);

 assert.deepEqual(
  result.candidates[0].fieldMapping.fields.externalId,
  ['id']
 );

});

test('prefers higher discovery score', () => {

 const result = deduplicate([
  candidate({ score: 0.7 }),
  candidate({ score: 0.98 })
 ]);

 assert.equal(result.candidates[0].score, 0.98);
 assert.equal(result.diagnostics.replacements, 1);

});

test('prefers larger sample at equal score', () => {

 const result = deduplicate([
  candidate({ sampleCount: 5 }),
  candidate({ sampleCount: 25 })
 ]);

 assert.equal(result.candidates[0].sampleCount, 25);

});

test('prefers image coverage at equal priority', () => {

 const result = deduplicate([
  candidate({ imageCoverage: 0.2 }),
  candidate({ imageCoverage: 0.95 })
 ]);

 assert.equal(result.candidates[0].imageCoverage, 0.95);

});

test('preserves first candidate on exact priority tie', () => {

 const first = candidate();

 const result = deduplicate([
  first,
  candidate({
   url: ENDPOINT + '?app_code=78887&page=2'
  })
 ]);

 assert.equal(result.candidates[0].url, first.url);
 assert.equal(result.diagnostics.replacements, 0);

});

test('detects incompatible field mappings', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   fieldMapping: {
    arrayPath: ['data'],
    fields: {
     externalId: ['event_id'],
     title: ['title'],
     start: ['start_date']
    }
   }
  })
 ]);

 assert.equal(result.candidates.length, 1);
 assert.equal(result.diagnostics.mappingConflicts, 1);
 assert.equal(result.diagnostics.conflictProfiles, 1);

});

test('does not merge incompatible mappings', () => {

 const preferred = candidate({
  score: 0.99,
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    externalId: ['event_id'],
    title: ['title'],
    start: ['start_date']
   }
  }
 });

 const result = deduplicate([
  candidate(),
  preferred
 ]);

 assert.deepEqual(
  result.candidates[0].fieldMapping,
  preferred.fieldMapping
 );

});

test('detects different image mappings', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   imageMapping: {
    paths: [['photos']]
   }
  })
 ]);

 assert.equal(result.diagnostics.mappingConflicts, 1);

});

test('ignores field mapping object key order', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   fieldMapping: {
    fields: {
     start: ['inizio'],
     title: ['nome'],
     externalId: ['id']
    },
    arrayPath: ['data']
   }
  })
 ]);

 assert.equal(result.diagnostics.mappingConflicts, 0);

});

test('counts distinct conflicting signatures once', () => {

 const alternate = candidate({
  imageMapping: {
   paths: [['photos']]
  }
 });

 const result = deduplicate([
  candidate(),
  alternate,
  alternate,
  alternate
 ]);

 assert.equal(result.diagnostics.duplicates, 3);
 assert.equal(result.diagnostics.mappingConflicts, 1);
 assert.equal(result.diagnostics.conflictProfiles, 1);

});

test('rejects unauthorized host before deduplication', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   url: 'https://example.com/api/eventi'
  })
 ]);

 assert.equal(result.candidates.length, 1);
 assert.equal(result.diagnostics.rejected, 1);

});

test('preserves mandatory manual approval', () => {

 const result = deduplicate([
  candidate({
   requiresApproval: false,
   approved: true
  })
 ]);

 assert.equal(result.candidates[0].requiresApproval, true);
 assert.equal(result.candidates[0].approved, undefined);

});

test('handles empty candidate array', () => {

 const result = deduplicate([]);

 assert.equal(result.status, 'COMPLETED');
 assert.equal(result.candidates.length, 0);
 assert.equal(result.diagnostics.uniqueProfiles, 0);
 assert.equal(result.diagnostics.outputBytes, 2);

});

test('handles invalid candidate collection', () => {

 const result = deduplicate(null);

 assert.equal(result.status, 'INVALID_CANDIDATES');
 assert.equal(result.candidates.length, 0);

});

test('preserves maximum candidate processing limit', () => {

 const result = deduplicate(
  Array.from({ length: 40 }, () => candidate())
 );

 assert.equal(result.candidates.length, 1);
 assert.equal(result.diagnostics.accepted, 30);
 assert.equal(result.diagnostics.ignored, 10);
 assert.equal(result.diagnostics.duplicates, 29);

});

test('reports accurate deduplicated output bytes', () => {

 const result = deduplicate([
  candidate(),
  candidate()
 ]);

 assert.equal(
  result.diagnostics.outputBytes,
  Buffer.byteLength(JSON.stringify(result.candidates))
 );

});

test('does not mutate original candidates', () => {

 const items = [
  candidate(),
  candidate({ score: 0.99 })
 ];

 const original = structuredClone(items);

 deduplicate(items);

 assert.deepEqual(items, original);

});

test('reports individual conflicting profile', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   imageMapping: {
    paths: [['photos']]
   }
  })
 ]);

 const conflicts = result.diagnostics.profileConflicts;

 assert.equal(conflicts.length, 1);

 assert.equal(
  conflicts[0].profileUrl,
  result.candidates[0].profileUrl
 );

 assert.equal(conflicts[0].distinctMappings, 2);
 assert.equal(conflicts[0].requiresReview, true);

});

test('reports selected candidate quality in conflict', () => {

 const result = deduplicate([
  candidate({ score: 0.7 }),
  candidate({
   score: 0.99,
   sampleCount: 25,
   imageCoverage: 0.95,
   imageMapping: {
    paths: [['photos']]
   }
  })
 ]);

 const conflict = result.diagnostics.profileConflicts[0];

 assert.equal(conflict.selectedScore, 0.99);
 assert.equal(conflict.selectedSampleCount, 25);
 assert.equal(conflict.selectedImageCoverage, 0.95);

});

test('does not report conflict for identical mappings', () => {

 const result = deduplicate([
  candidate(),
  candidate(),
  candidate()
 ]);

 assert.deepEqual(
  result.diagnostics.profileConflicts,
  []
 );

});

test('isolates conflicts between territorial profiles', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   imageMapping: {
    paths: [['photos']]
   }
  }),
  candidate({
   url: ENDPOINT + '?app_code=78886'
  })
 ]);

 assert.equal(result.candidates.length, 2);

 assert.equal(
  result.diagnostics.profileConflicts.length,
  1
 );

 assert.ok(
  result.diagnostics.profileConflicts[0]
   .profileUrl.includes('app_code=78887')
 );

});

test('reports multiple conflicting profiles separately', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   imageMapping: {
    paths: [['photos']]
   }
  }),
  candidate({
   url: ENDPOINT + '?app_code=78886'
  }),
  candidate({
   url: ENDPOINT + '?app_code=78886',
   imageMapping: {
    paths: [['gallery']]
   }
  })
 ]);

 assert.equal(result.diagnostics.conflictProfiles, 2);

 assert.equal(
  result.diagnostics.profileConflicts.length,
  2
 );

 const urls = new Set(
  result.diagnostics.profileConflicts.map(
   conflict => conflict.profileUrl
  )
 );

 assert.equal(urls.size, 2);

});

test('counts three distinct mappings for one profile', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   imageMapping: {
    paths: [['photos']]
   }
  }),
  candidate({
   imageMapping: {
    paths: [['gallery']]
   }
  }),
  candidate({
   imageMapping: {
    paths: [['gallery']]
   }
  })
 ]);

 assert.equal(result.diagnostics.conflictProfiles, 1);
 assert.equal(result.diagnostics.mappingConflicts, 2);

 assert.equal(
  result.diagnostics.profileConflicts[0].distinctMappings,
  3
 );

});

test('does not expose full mappings in conflict diagnostics', () => {

 const result = deduplicate([
  candidate(),
  candidate({
   imageMapping: {
    paths: [['photos']]
   }
  })
 ]);

 const conflict = result.diagnostics.profileConflicts[0];

 assert.deepEqual(
  Object.keys(conflict).sort(),
  [
   'profileUrl',
   'distinctMappings',
   'selectedScore',
   'selectedSampleCount',
   'selectedImageCoverage',
   'requiresReview'
  ].sort()
 );

});

test('returns empty conflict diagnostics without candidates', () => {

 const result = deduplicate([]);

 assert.deepEqual(
  result.diagnostics.profileConflicts,
  []
 );

 assert.equal(result.diagnostics.conflictProfiles, 0);

});

function largeBudgetCandidate(overrides = {}) {

 const longPath = Array.from(
  { length: 12 },
  (_, index) =>
   'field_' + index + '_' + 'x'.repeat(65)
 );

 return candidate({

  fieldMapping: {

   arrayPath: ['data'],

   fields: {
    externalId: longPath,
    title: longPath,
    start: longPath,
    end: longPath,
    venue: longPath,
    city: longPath,
    address: longPath,
    latitude: longPath,
    longitude: longPath,
    description: longPath,
    category: longPath
   }

  },

  ...overrides

 });

}

test('deduplicates before applying final metadata budget', () => {

 const observations = Array.from(
  { length: 20 },
  () => largeBudgetCandidate()
 );

 observations.push(
  largeBudgetCandidate({
   url: ENDPOINT + '?app_code=78886'
  })
 );

 const result = deduplicate(observations);

 assert.equal(result.candidates.length, 2);

 assert.equal(
  result.diagnostics.duplicates,
  19
 );

 assert.equal(
  result.diagnostics.budgetRejectedProfiles,
  0
 );

 assert.ok(
  result.diagnostics.validationBytes >
  64 * 1024
 );

 assert.ok(
  result.diagnostics.outputBytes <=
  64 * 1024
 );

});

test('enforces final budget on unique profiles', () => {

 const observations = Array.from(
  { length: 20 },
  (_, index) => largeBudgetCandidate({
   url: ENDPOINT + '?app_code=' + (78000 + index)
  })
 );

 const result = deduplicate(observations);

 assert.equal(
  result.diagnostics.validatedProfiles,
  20
 );

 assert.ok(result.candidates.length < 20);

 assert.ok(
  result.diagnostics.budgetRejectedProfiles > 0
 );

 assert.ok(
  result.diagnostics.outputBytes <=
  64 * 1024
 );

});

test('prioritizes higher quality profiles under budget pressure', () => {

 const observations = Array.from(
  { length: 20 },
  (_, index) => largeBudgetCandidate({
   url: ENDPOINT + '?app_code=' + (78000 + index),
   score: 0.6
  })
 );

 observations.push(
  largeBudgetCandidate({
   url: ENDPOINT + '?app_code=79999',
   score: 0.99
  })
 );

 const result = deduplicate(observations);

 assert.ok(
  result.candidates.some(
   item => item.profileUrl.includes('app_code=79999')
  )
 );

});

test('preserves discovery order after budget selection', () => {

 const observations = Array.from(
  { length: 20 },
  (_, index) => largeBudgetCandidate({
   url: ENDPOINT + '?app_code=' + (78000 + index),
   score: index % 2 === 0 ? 0.7 : 0.99
  })
 );

 const result = deduplicate(observations);

 const codes = result.candidates.map(
  item => Number(
   new URL(item.profileUrl)
    .searchParams.get('app_code')
  )
 );

 assert.ok(codes.length > 1);

 assert.deepEqual(
  codes,
  [...codes].sort((a, b) => a - b)
 );

});

test('reports exact final serialized byte count', () => {

 const result = deduplicate(
  Array.from(
   { length: 20 },
   (_, index) => largeBudgetCandidate({
    url: ENDPOINT + '?app_code=' + (78000 + index)
   })
  )
 );

 assert.equal(
  result.diagnostics.outputBytes,
  Buffer.byteLength(
   JSON.stringify(result.candidates),
   'utf8'
  )
 );

});

test('accounts for all validated unique profiles', () => {

 const result = deduplicate(
  Array.from(
   { length: 20 },
   (_, index) => largeBudgetCandidate({
    url: ENDPOINT + '?app_code=' + (78000 + index)
   })
  )
 );

 assert.equal(
  result.diagnostics.validatedProfiles,
  result.diagnostics.uniqueProfiles +
  result.diagnostics.budgetRejectedProfiles
 );

});

test('reports configured validation and output budgets', () => {

 const result = deduplicate([
  largeBudgetCandidate()
 ]);

 assert.equal(
  result.diagnostics.budgetLimit,
  64 * 1024
 );

 assert.equal(
  result.diagnostics.validationBudgetLimit,
  512 * 1024
 );

 assert.ok(
  result.diagnostics.validationBytes <=
  result.diagnostics.validationBudgetLimit
 );

});

test('preserves observation limit with large candidates', () => {

 const result = deduplicate(
  Array.from(
   { length: 40 },
   () => largeBudgetCandidate()
  )
 );

 assert.equal(
  result.diagnostics.received,
  40
 );

 assert.equal(
  result.diagnostics.ignored,
  10
 );

 assert.equal(
  result.candidates.length,
  1
 );

 assert.ok(
  result.diagnostics.validationBytes <=
  512 * 1024
 );

});
