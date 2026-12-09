
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 buildApiProfile
} from '../services/eventi/event-api-profile.service.js';

import {
 verifyApiProfile
} from '../services/eventi/event-api-profile-verification.service.js';

// V3.4.4D.2D.5.4C
// API Profile Verification Engine Tests

const DOMAIN = 'example.org';

const BASE =
 'https://example.org/api/eventi?app_code=78887';

function event(id) {
 return {
  id,
  nome: `Evento ${id}`,
  inizio: '20-12-2026 20:00',
  fine: '20-12-2026 22:00',
  card_images: [
   `https://example.org/images/${id}.jpg`
  ]
 };
}

function candidate(overrides = {}) {
 return {
  url: BASE,
  path: ['data'],
  score: 0.9,

  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    externalId: ['id'],
    title: ['nome'],
    start: ['inizio'],
    end: ['fine']
   }
  },

  imageMapping: {
   paths: [
    ['card_images']
   ]
  },

  paginationConfig: {
   mode: 'unverified'
  },

  ...overrides
 };
}

function profile(overrides = {}) {
 return buildApiProfile(
  candidate(overrides),
  DOMAIN
 );
}

function response(data, meta = {}) {
 return {
  status: 200,
  body: {
   data,
   meta
  }
 };
}

function fixture(options = {}) {
 const calls = [];

 const settings = {
  profile: profile(),
  domain: DOMAIN,

  paginationConfig: {
   mode: 'single'
  },

  async fetchJson(rawUrl) {
   calls.push(rawUrl);

   const url = new URL(rawUrl);

   if (options.handler) {
    return options.handler(url);
   }

   return response(
    [event(1), event(2)],
    { total: 2 }
   );
  },

  ...options.settings
 };

 return {
  calls,
  run: () => verifyApiProfile(settings)
 };
}

// 1. PAGE

test('verifies page pagination', async () => {
 const f = fixture({
  settings: {
   paginationConfig: {
    mode: 'page'
   }
  },

  handler(url) {
   const page = Number(
    url.searchParams.get('page')
   );

   return response(
    [event(page)],
    {
     current_page: page,
     last_page: 2,
     total: 2
    }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(r.diagnostics.pages, 2);
 assert.equal(r.diagnostics.records, 2);
 assert.equal(f.calls.length, 2);
});

// 2. OFFSET

test('verifies offset pagination', async () => {
 const f = fixture({
  settings: {
   paginationConfig: {
    mode: 'offset',
    pageSize: 2
   }
  },

  handler(url) {
   const offset = Number(
    url.searchParams.get('offset')
   );

   return response(
    [
     event(offset + 1),
     event(offset + 2)
    ],
    { total: 4 }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(r.diagnostics.records, 4);
 assert.equal(f.calls.length, 2);

 assert.deepEqual(
  f.calls.map(raw =>
   new URL(raw).searchParams.get('offset')
  ),
  ['0', '2']
 );
});

// 3. CURSOR

test('verifies cursor pagination', async () => {
 const f = fixture({
  settings: {
   paginationConfig: {
    mode: 'cursor',
    nextCursorPath: ['meta', 'next_cursor']
   }
  },

  handler(url) {
   const cursor =
    url.searchParams.get('cursor');

   return cursor === null
    ? response(
       [event(1)],
       {
        total: 2,
        next_cursor: 'next123'
       }
      )
    : response(
       [event(2)],
       {
        total: 2,
        next_cursor: null
       }
      );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(r.diagnostics.records, 2);
 assert.equal(f.calls.length, 2);

 assert.equal(
  new URL(f.calls[1])
   .searchParams.get('cursor'),
  'next123'
 );
});

// 4. SINGLE

test('verifies single response pagination', async () => {
 const f = fixture();
 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(r.diagnostics.pages, 1);
 assert.equal(r.diagnostics.records, 2);
 assert.equal(f.calls.length, 1);

 assert.equal(
  r.profile.paginationConfig.mode,
  'single'
 );
});

// 5. PROFILE IDENTITY

test('preserves stable profile identity', async () => {
 const p = profile();

 const r = await fixture({
  settings: { profile: p }
 }).run();

 assert.equal(r.verified, true);

 assert.equal(
  r.profile.profileKey,
  p.profileKey
 );
});

// 6. CONFIGURATION HASH

test('updates configuration hash after verification', async () => {
 const p = profile();

 const r = await fixture({
  settings: { profile: p }
 }).run();

 assert.equal(r.verified, true);

 assert.notEqual(
  r.profile.configHash,
  p.configHash
 );

 assert.match(
  r.profile.configHash,
  /^[a-f0-9]{64}$/
 );
});

// 7. DETERMINISTIC HASH

test('produces deterministic configuration hashes', async () => {
 const a = await fixture().run();

 const b = await fixture({
  settings: {
   paginationConfig: {
    totalPath: ['meta', 'total'],
    mode: 'single'
   }
  }
 }).run();

 assert.equal(a.verified, true);
 assert.equal(b.verified, true);

 assert.equal(
  a.profile.configHash,
  b.profile.configHash
 );
});

// 8. FIELD MAPPING

test('preserves verified event mapping', async () => {
 const p = profile();

 const r = await fixture({
  settings: { profile: p }
 }).run();

 assert.equal(r.verified, true);

 assert.deepEqual(
  r.profile.fieldMapping,
  p.fieldMapping
 );
});

// 9. IMAGE MAPPING

test('preserves verified image mapping', async () => {
 const p = profile();

 const r = await fixture({
  settings: { profile: p }
 }).run();

 assert.equal(r.verified, true);

 assert.deepEqual(
  r.profile.imageMapping,
  p.imageMapping
 );
});

// 10. TERRITORIAL FILTERS

test('preserves persistent territorial filters', async () => {
 const f = fixture();
 const r = await f.run();

 assert.equal(r.verified, true);

 assert.equal(
  r.profile.queryParams.app_code,
  '78887'
 );

 assert.equal(
  new URL(f.calls[0])
   .searchParams.get('app_code'),
  '78887'
 );
});

// 11. DOMAIN

test('rejects unauthorized domains before transport', async () => {
 const f = fixture({
  settings: {
   domain: 'other.example.org'
  }
 });

 await assert.rejects(
  f.run,
  /INVALID/
 );

 assert.equal(f.calls.length, 0);
});

// 12. IDENTITY

test('rejects modified profile identity', async () => {
 const f = fixture({
  settings: {
   profile: {
    ...profile(),
    profileKey: '0'.repeat(64)
   }
  }
 });

 await assert.rejects(
  f.run,
  /API_VERIFICATION_IDENTITY_MISMATCH/
 );

 assert.equal(f.calls.length, 0);
});

// 13. SENSITIVE PARAMETERS

test('rejects sensitive persistent parameters', async () => {
 const p = profile();

 const f = fixture({
  settings: {
   profile: {
    ...p,
    queryParams: {
     ...p.queryParams,
     token: 'private'
    }
   }
  }
 });

 await assert.rejects(
  f.run,
  /INVALID/
 );

 assert.equal(f.calls.length, 0);
});

// 14. EVENT IDENTIFIER

test('requires external event identifier mapping', async () => {
 const p = profile({
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    title: ['nome'],
    start: ['inizio']
   }
  }
 });

 const f = fixture({
  settings: { profile: p }
 });

 await assert.rejects(
  f.run,
  /API_VERIFICATION_ID_MAPPING_REQUIRED/
 );

 assert.equal(f.calls.length, 0);
});

// 15. LEGACY MAPPING

test('rejects incomplete legacy event mappings', async () => {
 const p = profile({
  fieldMapping: undefined
 });

 const f = fixture({
  settings: { profile: p }
 });

 await assert.rejects(
  f.run,
  /INVALID/
 );

 assert.equal(f.calls.length, 0);
});

// 16. UNVERIFIED PAGINATION

test('rejects unverified pagination configuration', async () => {
 const f = fixture({
  settings: {
   paginationConfig: {
    mode: 'unverified'
   }
  }
 });

 await assert.rejects(
  f.run,
  /INVALID_PAGINATION_MODE/
 );

 assert.equal(f.calls.length, 0);
});

// 17. INITIAL OFFSET

test('rejects verification starting at nonzero offset', async () => {
 const f = fixture({
  settings: {
   paginationConfig: {
    mode: 'offset',
    firstOffset: 10,
    pageSize: 20
   }
  }
 });

 await assert.rejects(
  f.run,
  /API_VERIFICATION_OFFSET_INVALID/
 );

 assert.equal(f.calls.length, 0);
});

// 18. INCOMPLETE EXTRACTION

test('rejects incomplete extraction', async () => {
 const f = fixture({
  handler() {
   return response(
    [event(1)],
    { total: 3 }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);

 assert.equal(
  r.reason,
  'INCOMPLETE_EXTRACTION'
 );

 assert.equal(
  Object.hasOwn(r, 'profile'),
  false
 );
});

// 19. EMPTY EXTRACTION

test('rejects empty extraction as verification evidence', async () => {
 const f = fixture({
  handler() {
   return response(
    [],
    { total: 0 }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);

 assert.equal(
  r.reason,
  'EMPTY_EXTRACTION'
 );

 assert.equal(
  r.diagnostics.records,
  0
 );
});

// 20. DUPLICATES

test('rejects extraction containing duplicate records', async () => {
 const f = fixture({
  handler() {
   return response(
    [event(1), event(1)],
    { total: 2 }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);

 assert.ok(
  r.diagnostics.warnings.includes(
   'DUPLICATE_RECORD'
  )
 );
});

// 21. RATE LIMIT

test('handles HTTP 429 without verification', async () => {
 const f = fixture({
  handler() {
   return {
    status: 429,
    body: null
   };
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);
 assert.equal(f.calls.length, 1);

 assert.ok(
  r.diagnostics.warnings.includes(
   'RATE_LIMIT'
  )
 );
});

// 22. PAGE LIMIT

test('rejects extraction truncated by page limit', async () => {
 const f = fixture({
  settings: {
   maxPages: 1,

   paginationConfig: {
    mode: 'page'
   }
  },

  handler() {
   return response(
    [event(1)],
    {
     current_page: 1,
     last_page: 3,
     total: 3
    }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);
 assert.equal(f.calls.length, 1);

 assert.ok(
  r.diagnostics.warnings.includes(
   'PAGE_LIMIT'
  )
 );
});

// 23. RECORD LIMIT

test('rejects extraction truncated by record limit', async () => {
 const f = fixture({
  settings: {
   maxRecords: 1
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);

 assert.equal(
  r.diagnostics.records,
  1
 );

 assert.ok(
  r.diagnostics.warnings.includes(
   'RECORD_LIMIT'
  )
 );
});

// 24. LEGACY IMAGE MAPPING

test('normalizes legacy empty image mappings', async () => {
 const p = profile({
  imageMapping: undefined
 });

 assert.deepEqual(
  p.imageMapping,
  {}
 );

 const r = await fixture({
  settings: { profile: p }
 }).run();

 assert.equal(r.verified, true);

 assert.deepEqual(
  r.profile.imageMapping,
  { paths: [] }
 );
});

// 25. ADMINISTRATIVE APPROVAL

test('technical verification never grants administrative approval', async () => {
 const f = fixture({
  settings: {
   profile: {
    ...profile(),
    status: 'approved',
    requiresApproval: false
   }
  }
 });

 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(r.requiresApproval, true);

 assert.equal(
  Object.hasOwn(r.profile, 'status'),
  false
 );

 assert.equal(
  Object.hasOwn(r.profile, 'approved'),
  false
 );

 assert.equal(
  Object.hasOwn(r.profile, 'approvedAt'),
  false
 );
});

// V3.4.4D.2D.5.4D.2
// Candidate configuration integrity tests

async function rejectsAlteredConfig(p) {
 const f = fixture({
  settings: {
   profile: p
  }
 });

 await assert.rejects(
  f.run,
  /API_VERIFICATION_CONFIG_HASH_MISMATCH/
 );

 assert.equal(f.calls.length, 0);
}

test('rejects missing configuration hash', async () => {
 const p = profile();

 delete p.configHash;

 await rejectsAlteredConfig(p);
});

test('rejects malformed configuration hash', async () => {
 const p = profile();

 p.configHash = 'invalid-hash';

 await rejectsAlteredConfig(p);
});

test('rejects forged configuration hash', async () => {
 const p = profile();

 p.configHash = '0'.repeat(64);

 await rejectsAlteredConfig(p);
});

test('rejects modified title mapping', async () => {
 const p = profile();

 p.fieldMapping.fields.title = ['other_title'];

 await rejectsAlteredConfig(p);
});

test('rejects modified event identifier mapping', async () => {
 const p = profile();

 p.fieldMapping.fields.externalId = ['other_id'];

 await rejectsAlteredConfig(p);
});

test('rejects modified event array path', async () => {
 const p = profile();

 p.fieldMapping.arrayPath = ['other_data'];

 await rejectsAlteredConfig(p);
});

test('rejects modified image mapping', async () => {
 const p = profile();

 p.imageMapping.paths = [
  ['other_images']
 ];

 await rejectsAlteredConfig(p);
});

test('rejects modified candidate pagination', async () => {
 const p = profile();

 p.paginationConfig = {
  mode: 'page'
 };

 await rejectsAlteredConfig(p);
});

test('accepts reordered configuration properties', async () => {
 const p = profile();

 p.fieldMapping = {
  fields: Object.fromEntries(
   Object.entries(p.fieldMapping.fields).reverse()
  ),
  arrayPath: p.fieldMapping.arrayPath
 };

 const f = fixture({
  settings: {
   profile: p
  }
 });

 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(f.calls.length, 1);
});

test('accepts updated quality without configuration changes', async () => {
 const p = profile();

 p.qualityScore = 95;

 const f = fixture({
  settings: {
   profile: p
  }
 });

 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(r.profile.qualityScore, 95);
 assert.equal(f.calls.length, 1);
});

// V3.4.4D.2D.5.4D.4
// Single-response completeness verification

test('rejects single response without declared total', async () => {
 const f = fixture({
  handler() {
   return response(
    [event(1), event(2)],
    {}
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);

 assert.equal(
  r.reason,
  'SINGLE_COMPLETENESS_UNVERIFIED'
 );

 assert.ok(
  r.diagnostics.warnings.includes(
   'SINGLE_TOTAL_REQUIRED'
  )
 );

 assert.equal(
  Object.hasOwn(r, 'profile'),
  false
 );
});

test('accepts single response with matching declared total', async () => {
 const f = fixture({
  handler() {
   return response(
    [event(1), event(2)],
    { total: 2 }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(r.diagnostics.total, 2);
 assert.equal(r.diagnostics.records, 2);
 assert.equal(r.requiresApproval, true);
});

test('rejects single response with excessive declared total', async () => {
 const f = fixture({
  handler() {
   return response(
    [event(1), event(2)],
    { total: 100 }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);

 assert.equal(
  Object.hasOwn(r, 'profile'),
  false
 );
});

test('rejects single response with understated total', async () => {
 const f = fixture({
  handler() {
   return response(
    [event(1), event(2)],
    { total: 1 }
   );
  }
 });

 const r = await f.run();

 assert.equal(r.verified, false);
});

test('rejects single response with invalid declared total', async () => {
 for (const total of [
  -1,
  1.5,
  'invalid'
 ]) {
  const f = fixture({
   handler() {
    return response(
     [event(1), event(2)],
     { total }
    );
   }
  });

  const r = await f.run();

  assert.equal(r.verified, false);
 }
});

test('accepts single response with custom total path', async () => {
 const f = fixture({
  settings: {
   paginationConfig: {
    mode: 'single',
    totalPath: ['count']
   }
  },

  handler() {
   return {
    status: 200,

    body: {
     data: [
      event(1),
      event(2)
     ],

     count: 2
    }
   };
  }
 });

 const r = await f.run();

 assert.equal(r.verified, true);
 assert.equal(r.diagnostics.total, 2);

 assert.deepEqual(
  r.profile.paginationConfig.totalPath,
  ['count']
 );
});

