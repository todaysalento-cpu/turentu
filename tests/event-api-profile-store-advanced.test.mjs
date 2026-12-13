
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 buildApiProfile
} from '../services/eventi/event-api-profile.service.js';

import {
 saveApiProfile,
 verifyAndSaveApiProfile,
 approveApiProfile,
 recordApiProfileResult
} from '../services/eventi/event-api-profile-store.service.js';

// V3.4.4D.2E.7
// Advanced API Profile Store Tests

const DOMAIN = 'example.com';

const CANDIDATE = {
 url: 'https://example.com/events?app_code=78887',
 path: ['data'],
 score: 0.9,
 fieldMapping: {
  arrayPath: ['data'],
  fields: {
   externalId: ['id'],
   title: ['nome'],
   start: ['inizio']
  }
 },
 imageMapping: {
  paths: []
 }
};

const PROFILE = buildApiProfile(
 CANDIDATE,
 DOMAIN
);

const HASH = PROFILE.configHash;

const RESULT = {
 expectedConfigHash: HASH,
 expectedRevision: '3'
};

function storedProfile(overrides = {}) {
 return {
  id: 1,
  source_id: 10,
  source_domain: DOMAIN,
  profile_key: PROFILE.profileKey,
  config_hash: PROFILE.configHash,
  endpoint_url: PROFILE.endpointUrl,
  query_params: PROFILE.queryParams,
  field_mapping: PROFILE.fieldMapping,
  pagination_config: PROFILE.paginationConfig,
  image_mapping: PROFILE.imageMapping,
  quality_score: PROFILE.qualityScore,
  revision: '1',
  status: 'candidate',
  ...overrides
 };
}

function mockDb(responses = []) {
 const calls = [];

 const db = {
  async query(sql, args) {
   calls.push({ sql, args });

   return {
    rows: responses[calls.length - 1] ?? []
   };
  }
 };

 return { db, calls };
}

function verificationOptions(overrides = {}) {
 return {
  paginationConfig: {
   mode: 'single'
  },

  async fetchJson() {
   return {
    status: 200,
    body: {
     data: [
      {
       id: 1,
       nome: 'Evento di prova',
       inizio: '20-12-2026 20:00'
      }
     ],
     meta: {
      total: 1
     }
    }
   };
  },

  ...overrides
 };
}

// ==================================================
// SAVE PROFILE
// ==================================================

test('save rejects missing source', async () => {
 const { db, calls } = mockDb([[]]);

 await assert.rejects(
  () => saveApiProfile(db, 10, CANDIDATE),
  /API_PROFILE_SOURCE_NOT_FOUND/
 );

 assert.equal(calls.length, 1);
});

test('save rejects source changed during persistence', async () => {
 const { db, calls } = mockDb([
  [{ dominio: DOMAIN }],
  []
 ]);

 await assert.rejects(
  () => saveApiProfile(db, 10, CANDIDATE),
  /API_PROFILE_SOURCE_CHANGED/
 );

 assert.equal(calls.length, 2);
});

test('save preserves existing configuration on conflict', async () => {
 const { db, calls } = mockDb([
  [{ dominio: DOMAIN }],
  [{ id: 1 }]
 ]);

 await saveApiProfile(db, 10, CANDIDATE);

 const sql = calls[1].sql;

 assert.match(sql, /ON CONFLICT/);

 assert.match(
  sql,
  /existing\.config_hash\s*=\s*EXCLUDED\.config_hash/
 );

 assert.doesNotMatch(
  sql,
  /status\s*=/
 );

 assert.doesNotMatch(
  sql,
  /revision\s*=/
 );
});

// ==================================================
// VERIFICATION PERSISTENCE
// ==================================================

test('verification rejects unavailable candidate', async () => {
 const { db, calls } = mockDb([[]]);

 await assert.rejects(
  () => verifyAndSaveApiProfile(
   db,
   1,
   verificationOptions()
  ),
  /API_PROFILE_NOT_VERIFIABLE/
 );

 assert.equal(calls.length, 1);
});

test('verification persists successful configuration', async () => {
 const { db, calls } = mockDb([
  [storedProfile()],
  [{ id: 1, revision: '2', status: 'candidate' }]
 ]);

 const result = await verifyAndSaveApiProfile(
  db,
  1,
  verificationOptions()
 );

 assert.equal(result.verified, true);
 assert.equal(result.requiresApproval, true);
 assert.equal(result.profile.status, 'candidate');
 assert.equal(result.profile.revision, '2');
 assert.equal(calls.length, 2);

 assert.notEqual(calls[1].args[1], HASH);

 assert.equal(
  JSON.parse(calls[1].args[3]).mode,
  'single'
 );

 assert.equal(
  JSON.parse(calls[1].args[5]).records,
  1
 );
});

test('verification never grants automatic approval', async () => {
 const { db, calls } = mockDb([
  [storedProfile()],
  [{ id: 1, status: 'candidate' }]
 ]);

 await verifyAndSaveApiProfile(
  db,
  1,
  verificationOptions()
 );

 const sql = calls[1].sql;

 assert.match(
  sql,
  /approved_config_hash\s*=\s*NULL/
 );

 assert.match(
  sql,
  /approved_at\s*=\s*NULL/
 );

 assert.match(
  sql,
  /target\.status\s*=\s*'candidate'/
 );

 assert.doesNotMatch(
  sql,
  /status\s*=\s*'approved'/
 );
});

test('verification rejects stale concurrent update', async () => {
 const { db, calls } = mockDb([
  [storedProfile()],
  []
 ]);

 await assert.rejects(
  () => verifyAndSaveApiProfile(
   db,
   1,
   verificationOptions()
  ),
  /API_PROFILE_VERIFICATION_STALE/
 );

 assert.equal(calls.length, 2);

 assert.match(
  calls[1].sql,
  /target\.config_hash\s*=\s*\$7/
 );

 assert.match(
  calls[1].sql,
  /target\.revision\s*=\s*\$8/
 );

 assert.equal(calls[1].args[6], HASH);
 assert.equal(calls[1].args[7], '1');
});

test('verification guards source identity and domain', async () => {
 const { db, calls } = mockDb([
  [storedProfile()],
  [{ id: 1 }]
 ]);

 await verifyAndSaveApiProfile(
  db,
  1,
  verificationOptions()
 );

 const sql = calls[1].sql;

 assert.match(
  sql,
  /target\.profile_key\s*=\s*\$9/
 );

 assert.match(
  sql,
  /source\.dominio\s*=\s*\$10/
 );

 assert.match(
  sql,
  /target\.source_id\s*=\s*\$11/
 );

 assert.equal(calls[1].args[8], PROFILE.profileKey);
 assert.equal(calls[1].args[9], DOMAIN);
 assert.equal(calls[1].args[10], 10);
});

test('incomplete verification performs no database update', async () => {
 const { db, calls } = mockDb([
  [storedProfile()]
 ]);

 const result = await verifyAndSaveApiProfile(
  db,
  1,
  verificationOptions({
   async fetchJson() {
    return {
     status: 200,
     body: {
      data: [
       {
        id: 1,
        nome: 'Evento',
        inizio: '20-12-2026 20:00'
       }
      ],
      meta: {
       total: 5
      }
     }
    };
   }
  })
 );

 assert.equal(result.verified, false);
 assert.equal(calls.length, 1);
});

test('rate limited verification performs no database update', async () => {
 const { db, calls } = mockDb([
  [storedProfile()]
 ]);

 const result = await verifyAndSaveApiProfile(
  db,
  1,
  verificationOptions({
   async fetchJson() {
    return {
     status: 429,
     body: null
    };
   }
  })
 );

 assert.equal(result.verified, false);
 assert.equal(calls.length, 1);
});

test('verification rejects altered stored configuration', async () => {
 const { db, calls } = mockDb([
  [
   storedProfile({
    config_hash: 'a'.repeat(64)
   })
  ]
 ]);

 let requests = 0;

 await assert.rejects(
  () => verifyAndSaveApiProfile(
   db,
   1,
   verificationOptions({
    async fetchJson() {
     requests++;
     throw new Error('UNEXPECTED_REQUEST');
    }
   })
  ),
  /API_VERIFICATION_CONFIG_HASH_MISMATCH/
 );

 assert.equal(requests, 0);
 assert.equal(calls.length, 1);
});

// ==================================================
// RESULT VALIDATION
// ==================================================

test('result rejects unsupported outcomes', async () => {
 const { db, calls } = mockDb();

 for (const outcome of [
  '',
  'unknown',
  'approved',
  null
 ]) {
  await assert.rejects(
   () => recordApiProfileResult(
    db,
    1,
    outcome,
    RESULT
   ),
   /API_PROFILE_RESULT_INVALID/
  );
 }

 assert.equal(calls.length, 0);
});

test('result rejects invalid suspension thresholds', async () => {
 const { db, calls } = mockDb();

 for (const threshold of [
  0,
  -1,
  101,
  1.5,
  '3',
  NaN,
  Infinity
 ]) {
  await assert.rejects(
   () => recordApiProfileResult(
    db,
    1,
    'failure',
    {
     ...RESULT,
     threshold
    }
   ),
   /API_PROFILE_RESULT_INVALID/
  );
 }

 assert.equal(calls.length, 0);
});

test('result requires configuration hash', async () => {
 const { db, calls } = mockDb();

 await assert.rejects(
  () => recordApiProfileResult(
   db,
   1,
   'success'
  ),
  /API_PROFILE_RESULT_HASH_INVALID/
 );

 assert.equal(calls.length, 0);
});

test('result rejects malformed hashes', async () => {
 const { db, calls } = mockDb();

 for (const expectedConfigHash of [
  '',
  'invalid',
  'a'.repeat(63),
  'a'.repeat(65),
  'g'.repeat(64),
  'A'.repeat(64)
 ]) {
  await assert.rejects(
   () => recordApiProfileResult(
    db,
    1,
    'success',
    {
     ...RESULT,
     expectedConfigHash
    }
   ),
   /API_PROFILE_RESULT_HASH_INVALID/
  );
 }

 assert.equal(calls.length, 0);
});

test('result rejects missing revision', async () => {
 const { db, calls } = mockDb();

 await assert.rejects(
  () => recordApiProfileResult(
   db,
   1,
   'success',
   {
    expectedConfigHash: HASH
   }
  ),
  /API_PROFILE_RESULT_REVISION_INVALID/
 );

 assert.equal(calls.length, 0);
});

test('result rejects invalid and unsafe revisions', async () => {
 const { db, calls } = mockDb();

 for (const expectedRevision of [
  '',
  0,
  -1,
  1.5,
  '01',
  'invalid',
  '9223372036854775808',
  Number.MAX_SAFE_INTEGER + 1,
  Infinity,
  NaN,
  true,
  false,
  {},
  [],
  null
 ]) {
  await assert.rejects(
   () => recordApiProfileResult(
    db,
    1,
    'success',
    {
     ...RESULT,
     expectedRevision
    }
   ),
   /API_PROFILE_RESULT_REVISION_INVALID/
  );
 }

 assert.equal(calls.length, 0);
});

test('result preserves large exact bigint revisions', async () => {
 const { db, calls } = mockDb();

 await recordApiProfileResult(
  db,
  1,
  'success',
  {
   ...RESULT,
   expectedRevision: 9007199254740993n
  }
 );

 assert.equal(
  calls[0].args[4],
  '9007199254740993'
 );
});

// ==================================================
// RESULT PERSISTENCE AND CONCURRENCY GUARDS
// ==================================================

test('result binds configuration hash and revision', async () => {
 const { db, calls } = mockDb();

 await recordApiProfileResult(
  db,
  15,
  'failure',
  {
   ...RESULT,
   threshold: 5
  }
 );

 assert.deepEqual(
  calls[0].args,
  [15, 'failure', 5, HASH, '3']
 );

 assert.match(
  calls[0].sql,
  /target\.config_hash\s*=\s*\$4/
 );

 assert.match(
  calls[0].sql,
  /target\.revision\s*=\s*\$5::bigint/
 );
});

test('result requires approved and verified configuration', async () => {
 const { db, calls } = mockDb();

 await recordApiProfileResult(
  db,
  1,
  'success',
  RESULT
 );

 const sql = calls[0].sql;

 assert.match(
  sql,
  /target\.status\s*=\s*'approved'/
 );

 assert.match(
  sql,
  /target\.approved_config_hash\s*=\s*target\.config_hash/
 );

 assert.match(
  sql,
  /target\.verified_config_hash\s*=\s*target\.config_hash/
 );
});

test('result guards enabled source and matching domain', async () => {
 const { db, calls } = mockDb();

 await recordApiProfileResult(
  db,
  1,
  'success',
  RESULT
 );

 const sql = calls[0].sql;

 assert.match(
  sql,
  /source\.estrazione_eventi_abilitata\s+IS\s+TRUE/
 );

 assert.match(
  sql,
  /target\.source_id\s*=\s*source\.id/
 );

 assert.match(
  sql,
  /LOWER\(source\.dominio\)\s*=/
 );
});

test('result returns null when guarded update matches no row', async () => {
 const { db, calls } = mockDb([[]]);

 const result = await recordApiProfileResult(
  db,
  1,
  'failure',
  RESULT
 );

 assert.equal(result, null);
 assert.equal(calls.length, 1);
});

test('result query increments revision on suspension', async () => {
 const { db, calls } = mockDb();

 await recordApiProfileResult(
  db,
  1,
  'failure',
  RESULT
 );

 const sql = calls[0].sql;

 assert.match(
  sql,
  /WHEN \$2 = 'failure'\s+AND target\.consecutive_failures \+ 1 >= \$3\s+THEN 'suspended'/
 );

 assert.match(
  sql,
  /revision\s*=\s*target\.revision\s*\+\s*CASE\s+WHEN \$2 = 'failure'\s+AND target\.consecutive_failures \+ 1 >= \$3\s+THEN 1\s+ELSE 0/
 );
});

test('result query resets consecutive failures on success', async () => {
 const { db, calls } = mockDb();

 await recordApiProfileResult(
  db,
  1,
  'success',
  RESULT
 );

 assert.match(
  calls[0].sql,
  /consecutive_failures\s*=\s*CASE\s+WHEN \$2 = 'success' THEN 0/
 );

 assert.match(
  calls[0].sql,
  /WHEN \$2 = 'success' THEN NOW\(\)/
 );
});

test('rate limited result query does not increment failure counters', async () => {
 const { db, calls } = mockDb();

 await recordApiProfileResult(
  db,
  1,
  'rate_limited',
  RESULT
 );

 assert.deepEqual(
  calls[0].args,
  [1, 'rate_limited', 3, HASH, '3']
 );

 assert.match(
  calls[0].sql,
  /failure_count\s*=\s*target\.failure_count\s*\+\s*CASE\s+WHEN \$2 = 'failure' THEN 1\s+ELSE 0/
 );

 assert.match(
  calls[0].sql,
  /ELSE target\.consecutive_failures/
 );
});

test('result returns updated row confirmed by database', async () => {
 const updated = {
  id: 1,
  status: 'suspended',
  revision: '4',
  consecutive_failures: 3
 };

 const { db } = mockDb([
  [updated]
 ]);

 const result = await recordApiProfileResult(
  db,
  1,
  'failure',
  RESULT
 );

 assert.deepEqual(result, updated);
});

test('approval preserves exact bigint revision', async () => {
 const { db, calls } = mockDb();

 await approveApiProfile(
  db,
  1,
  {
   expectedConfigHash: HASH,
   expectedRevision: 9007199254740993n
  }
 );

 assert.equal(
  calls[0].args[2],
  '9007199254740993'
 );
});
