
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 buildApiProfile
} from '../services/eventi/event-api-profile.service.js';

import {
 saveApiProfile,
 approveApiProfile,
 recordApiProfileResult
} from '../services/eventi/event-api-profile-store.service.js';

// V3.4.4D.2E.6
// API Profile Store Compatibility Tests

const c = {
 url: 'https://example.com/events?app_code=78887&page=2',
 path: ['data'],
 score: 1
};

const HASH = buildApiProfile(
 c,
 'example.com'
).configHash;

const APPROVAL = {
 expectedConfigHash: HASH,
 expectedRevision: '1'
};

const RESULT = {
 expectedConfigHash: HASH,
 expectedRevision: '2'
};

function mockDb(rows = []) {
 const calls = [];

 const db = {
  async query(sql, args) {
   calls.push({ sql, args });
   return { rows };
  }
 };

 return { db, calls };
}

// ==================================================
// EXISTING PROFILE TESTS
// ==================================================

test('pagination does not change identity; territory does', () => {
 const p = buildApiProfile(c, 'example.com');

 assert.equal(
  p.profileKey,
  buildApiProfile({
   ...c,
   url: c.url.replace('page=2', 'page=3')
  }, 'example.com').profileKey
 );

 assert.notEqual(
  p.profileKey,
  buildApiProfile({
   ...c,
   url: c.url.replace('78887', '78886')
  }, 'example.com').profileKey
 );
});

test('rejects foreign hosts and sensitive or duplicate params', () => {
 for (const url of [
  'https://other.com/events',
  'https://example.com/events?token=abc',
  'https://example.com/events?app_code=1&app_code=2'
 ]) {
  assert.throws(() =>
   buildApiProfile({
    ...c,
    url
   }, 'example.com')
  );
 }
});

test('store uses parameterized upsert without changing approval', async () => {
 const calls = [];

 const db = {
  async query(sql, args) {
   calls.push({ sql, args });

   return {
    rows: [
     calls.length === 1
      ? { dominio: 'example.com' }
      : { id: 1 }
    ]
   };
  }
 };

 assert.equal(
  (await saveApiProfile(db, 1, c)).id,
  1
 );

 assert.match(
  calls[1].sql,
  /ON CONFLICT/
 );

 assert.doesNotMatch(
  calls[1].sql,
  /status\s*=/
 );

 assert.equal(
  calls[1].args.length,
  10
 );

 assert.equal(
  calls[1].args[2],
  HASH
 );
});

// ==================================================
// APPROVAL AND RESULT COMPATIBILITY
// V3.4.4D.2E.6
// ==================================================

test('approval and outcome use guarded updates', async () => {
 const { db, calls } = mockDb();

 await approveApiProfile(
  db,
  1,
  APPROVAL
 );

 await recordApiProfileResult(
  db,
  1,
  'rate_limited',
  RESULT
 );

 assert.equal(
  calls.length,
  2
 );

 assert.match(
  calls[0].sql,
  /candidate[\s\S]*suspended/
 );

 assert.deepEqual(
  calls[0].args,
  [1, HASH, '1']
 );

 assert.deepEqual(
  calls[1].args,
  [1, 'rate_limited', 3, HASH, '2']
 );

 assert.match(
  calls[1].sql,
  /status\s*=\s*'approved'/
 );

 assert.match(
  calls[1].sql,
  /target\.config_hash\s*=\s*\$4/
 );

 assert.match(
  calls[1].sql,
  /target\.revision\s*=\s*\$5::bigint/
 );

 assert.match(
  calls[1].sql,
  /target\.approved_config_hash\s*=\s*target\.config_hash/
 );

 assert.match(
  calls[1].sql,
  /target\.verified_config_hash\s*=\s*target\.config_hash/
 );
});

// ==================================================
// ADVANCED APPROVAL TESTS
// ==================================================

test('approval rejects missing configuration hash', async () => {
 const { db, calls } = mockDb();

 await assert.rejects(
  () => approveApiProfile(db, 1),
  /API_PROFILE_APPROVAL_HASH_INVALID/
 );

 assert.equal(calls.length, 0);
});

test('approval rejects malformed configuration hashes', async () => {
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
   () => approveApiProfile(db, 1, {
    expectedConfigHash,
    expectedRevision: '1'
   }),
   /API_PROFILE_APPROVAL_HASH_INVALID/
  );
 }

 assert.equal(calls.length, 0);
});

test('approval rejects missing revision', async () => {
 const { db, calls } = mockDb();

 await assert.rejects(
  () => approveApiProfile(db, 1, {
   expectedConfigHash: HASH
  }),
  /API_PROFILE_APPROVAL_REVISION_INVALID/
 );

 assert.equal(calls.length, 0);
});

test('approval rejects invalid revisions', async () => {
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
   () => approveApiProfile(db, 1, {
    expectedConfigHash: HASH,
    expectedRevision
   }),
   /API_PROFILE_APPROVAL_REVISION_INVALID/
  );
 }

 assert.equal(calls.length, 0);
});

test('approval binds configuration hash and revision', async () => {
 const { db, calls } = mockDb();

 await approveApiProfile(
  db,
  15,
  {
   expectedConfigHash: HASH,
   expectedRevision: '7'
  }
 );

 assert.equal(calls.length, 1);

 assert.deepEqual(
  calls[0].args,
  [15, HASH, '7']
 );

 assert.match(
  calls[0].sql,
  /AND\s+target\.config_hash\s*=\s*\$2/
 );

 assert.match(
  calls[0].sql,
  /AND\s+target\.revision\s*=\s*\$3::bigint/
 );

 assert.match(
  calls[0].sql,
  /revision\s*=\s*target\.revision\s*\+\s*1/
 );
});

test('approval requires verified operational configuration', async () => {
 const { db, calls } = mockDb();

 await approveApiProfile(
  db,
  1,
  APPROVAL
 );

 const sql = calls[0].sql;

 assert.match(
  sql,
  /target\.verified_config_hash\s*=\s*target\.config_hash/
 );

 assert.match(
  sql,
  /target\.verified_at\s+IS\s+NOT\s+NULL/
 );

 assert.match(
  sql,
  /pagination_config\s*->>\s*'mode'\s+IN\s*\('page','offset','cursor','single'\)/
 );

 assert.match(
  sql,
  /approved_config_hash\s*=\s*target\.config_hash/
 );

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

test('approval returns null when guarded update matches no row', async () => {
 const { db, calls } = mockDb();

 const result = await approveApiProfile(
  db,
  1,
  APPROVAL
 );

 assert.equal(result, null);
 assert.equal(calls.length, 1);
});

test('approval returns updated profile when database confirms approval', async () => {
 const approved = {
  id: 1,
  status: 'approved',
  config_hash: HASH,
  verified_config_hash: HASH,
  approved_config_hash: HASH,
  revision: '2'
 };

 const { db, calls } = mockDb([
  approved
 ]);

 const result = await approveApiProfile(
  db,
  1,
  APPROVAL
 );

 assert.deepEqual(
  result,
  approved
 );

 assert.equal(
  result.approved_config_hash,
  result.verified_config_hash
 );

 assert.equal(
  result.revision,
  '2'
 );

 assert.equal(calls.length, 1);
});
