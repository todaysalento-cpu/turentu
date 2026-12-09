
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 API_CANDIDATE_BUDGET,
 createApiCandidateBudget
} from '../services/eventi/event-api-candidate-budget.service.js';

function candidate(id = 1, size = 10) {
 return {
  profileUrl: 'https://example.org/api/events?city_id=' + id,
  metadata: 'x'.repeat(size),
  requiresApproval: true
 };
}

function candidates(count, size = 10) {
 return Array.from(
  { length: count },
  (_, index) => candidate(index + 1, size)
 );
}

function bytes(value) {
 return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

test('exposes default budget limits', () => {

 const budget = createApiCandidateBudget();

 assert.deepEqual(
  budget.diagnostics().limits,
  API_CANDIDATE_BUDGET
 );

});

test('starts with empty budget', () => {

 const budget = createApiCandidateBudget();
 const d = budget.diagnostics();

 assert.equal(d.sources, 0);
 assert.equal(d.totalProfiles, 0);
 assert.equal(d.totalBytes, 2);
 assert.equal(d.remainingProfiles, 120);

});

test('rejects invalid source profile limit', () => {

 assert.throws(
  () => createApiCandidateBudget({
   maxSourceProfiles: 31
  }),
  /INVALID_API_CANDIDATE_BUDGET/
 );

});

test('rejects invalid source byte limit', () => {

 assert.throws(
  () => createApiCandidateBudget({
   maxSourceBytes: 65537
  }),
  /INVALID_API_CANDIDATE_BUDGET/
 );

});

test('rejects invalid run profile limit', () => {

 assert.throws(
  () => createApiCandidateBudget({
   maxRunProfiles: 121
  }),
  /INVALID_API_CANDIDATE_BUDGET/
 );

});

test('rejects invalid run byte limit', () => {

 assert.throws(
  () => createApiCandidateBudget({
   maxRunBytes: 262145
  }),
  /INVALID_API_CANDIDATE_BUDGET/
 );

});

test('rejects zero negative and fractional limits', () => {

 for (const value of [0, -1, 1.5, NaN, Infinity]) {

  assert.throws(
   () => createApiCandidateBudget({
    maxSourceProfiles: value
   }),
   /INVALID_API_CANDIDATE_BUDGET/
  );

 }

});

test('rejects byte budgets smaller than empty array', () => {

 assert.throws(
  () => createApiCandidateBudget({
   maxSourceBytes: 1
  }),
  /INVALID_API_CANDIDATE_BUDGET/
 );

 assert.throws(
  () => createApiCandidateBudget({
   maxRunBytes: 1
  }),
  /INVALID_API_CANDIDATE_BUDGET/
 );

});

test('reserves valid source candidates', () => {

 const budget = createApiCandidateBudget();
 const items = candidates(3);

 const result = budget.reserve('source-1', items);

 assert.equal(result.accepted, true);
 assert.equal(result.status, 'RESERVED');
 assert.equal(result.profiles, 3);
 assert.equal(result.bytes, bytes(items));

});

test('tracks exact serialized source bytes', () => {

 const budget = createApiCandidateBudget();
 const items = candidates(5);

 budget.reserve('source-1', items);

 assert.equal(
  budget.diagnostics().totalBytes,
  bytes([items])
 );

});

test('tracks exact bytes across multiple sources', () => {

 const budget = createApiCandidateBudget();

 const a = candidates(3);
 const b = candidates(4);
 const c = candidates(5);

 budget.reserve('source-1', a);
 budget.reserve('source-2', b);
 budget.reserve('source-3', c);

 assert.equal(
  budget.diagnostics().totalBytes,
  bytes([a, b, c])
 );

 assert.equal(
  budget.diagnostics().totalProfiles,
  12
 );

});

test('counts UTF-8 bytes correctly', () => {

 const budget = createApiCandidateBudget();

 const items = [{
  profileUrl: 'https://example.org/api/events',
  metadata: 'Città – società – 🎵'
 }];

 budget.reserve('source-1', items);

 assert.equal(
  budget.diagnostics().totalBytes,
  bytes([items])
 );

});

test('rejects invalid source keys', () => {

 const budget = createApiCandidateBudget();

 for (const key of [
  null,
  undefined,
  42,
  '',
  '   ',
  'x'.repeat(513)
 ]) {

  const result = budget.reserve(
   key,
   candidates(1)
  );

  assert.equal(result.accepted, false);
  assert.equal(result.status, 'INVALID_RESERVATION');

 }

});

test('rejects non-array candidate collections', () => {

 const budget = createApiCandidateBudget();

 for (const value of [null, {}, 'invalid', 42]) {

  assert.equal(
   budget.reserve('source-1', value).status,
   'INVALID_RESERVATION'
  );

 }

});

test('rejects circular metadata safely', () => {

 const budget = createApiCandidateBudget();

 const item = {};
 item.circular = item;

 const result = budget.reserve(
  'source-1',
  [item]
 );

 assert.equal(result.accepted, false);
 assert.equal(result.status, 'INVALID_METADATA');
 assert.equal(budget.diagnostics().sources, 0);

});

test('enforces source profile limit', () => {

 const budget = createApiCandidateBudget();

 const result = budget.reserve(
  'source-1',
  candidates(31)
 );

 assert.equal(result.accepted, false);
 assert.equal(result.status, 'SOURCE_PROFILE_LIMIT');

 assert.equal(
  budget.diagnostics().rejectedSourceProfiles,
  1
 );

});

test('accepts exact source profile limit', () => {

 const budget = createApiCandidateBudget();

 assert.equal(
  budget.reserve('source-1', candidates(30)).accepted,
  true
 );

});

test('enforces source byte limit', () => {

 const budget = createApiCandidateBudget();

 const result = budget.reserve(
  'source-1',
  candidates(1, 65536)
 );

 assert.equal(result.accepted, false);
 assert.equal(result.status, 'SOURCE_BYTE_LIMIT');

 assert.equal(
  budget.diagnostics().rejectedSourceBytes,
  1
 );

});

test('accepts exact source byte limit', () => {

 const items = candidates(1);

 const budget = createApiCandidateBudget({
  maxSourceBytes: bytes(items)
 });

 assert.equal(
  budget.reserve('source-1', items).accepted,
  true
 );

});

test('enforces aggregate run profile limit', () => {

 const budget = createApiCandidateBudget();

 for (let i = 0; i < 4; i++) {

  assert.equal(
   budget.reserve(
    'source-' + i,
    candidates(30)
   ).accepted,
   true
  );

 }

 const result = budget.reserve(
  'source-5',
  candidates(1)
 );

 assert.equal(result.accepted, false);
 assert.equal(result.status, 'RUN_PROFILE_LIMIT');
 assert.equal(budget.diagnostics().totalProfiles, 120);

});

test('enforces aggregate run byte limit', () => {

 const budget = createApiCandidateBudget({
  maxRunBytes: 1000
 });

 const items = candidates(1, 600);

 assert.equal(
  budget.reserve('source-1', items).accepted,
  true
 );

 const result = budget.reserve('source-2', items);

 assert.equal(result.accepted, false);
 assert.equal(result.status, 'RUN_BYTE_LIMIT');
 assert.equal(budget.diagnostics().rejectedRunBytes, 1);

});

test('accepts exact aggregate byte limit', () => {

 const a = candidates(2);
 const b = candidates(3);

 const budget = createApiCandidateBudget({
  maxRunBytes: bytes([a, b])
 });

 assert.equal(budget.reserve('a', a).accepted, true);
 assert.equal(budget.reserve('b', b).accepted, true);

 assert.equal(
  budget.diagnostics().remainingBytes,
  0
 );

});

test('replaces existing reservation without double counting', () => {

 const budget = createApiCandidateBudget();

 budget.reserve('source-1', candidates(10));

 const replacement = candidates(15);

 budget.reserve('source-1', replacement);

 const d = budget.diagnostics();

 assert.equal(d.sources, 1);
 assert.equal(d.totalProfiles, 15);
 assert.equal(d.totalBytes, bytes([replacement]));

});

test('replacement preserves exact multi-source accounting', () => {

 const budget = createApiCandidateBudget();

 const a = candidates(4);
 const b = candidates(5);
 const replacement = candidates(8);

 budget.reserve('a', a);
 budget.reserve('b', b);
 budget.reserve('a', replacement);

 assert.equal(
  budget.diagnostics().totalBytes,
  bytes([replacement, b])
 );

 assert.equal(
  budget.diagnostics().totalProfiles,
  13
 );

});

test('failed replacement preserves previous reservation', () => {

 const budget = createApiCandidateBudget();

 budget.reserve('source-1', candidates(10));

 const before = budget.diagnostics();

 const result = budget.reserve(
  'source-1',
  candidates(31)
 );

 const after = budget.diagnostics();

 assert.equal(result.accepted, false);
 assert.equal(after.totalProfiles, before.totalProfiles);
 assert.equal(after.totalBytes, before.totalBytes);
 assert.equal(after.sources, before.sources);

});

test('failed global replacement preserves accounting', () => {

 const budget = createApiCandidateBudget({
  maxRunProfiles: 10
 });

 budget.reserve('a', candidates(5));
 budget.reserve('b', candidates(5));

 const before = budget.diagnostics();

 const result = budget.reserve(
  'a',
  candidates(6)
 );

 assert.equal(result.status, 'RUN_PROFILE_LIMIT');

 const after = budget.diagnostics();

 assert.equal(after.totalProfiles, before.totalProfiles);
 assert.equal(after.totalBytes, before.totalBytes);

});

test('releases source reservation', () => {

 const budget = createApiCandidateBudget();

 budget.reserve('a', candidates(10));

 assert.equal(budget.release('a'), true);

 const d = budget.diagnostics();

 assert.equal(d.sources, 0);
 assert.equal(d.totalProfiles, 0);
 assert.equal(d.totalBytes, 2);
 assert.equal(d.releasedSources, 1);

});

test('releases one source without affecting others', () => {

 const budget = createApiCandidateBudget();

 const remaining = candidates(5);

 budget.reserve('a', candidates(10));
 budget.reserve('b', remaining);

 budget.release('a');

 assert.equal(
  budget.diagnostics().totalBytes,
  bytes([remaining])
 );

 assert.equal(
  budget.diagnostics().totalProfiles,
  5
 );

});

test('empty reservation releases existing source', () => {

 const budget = createApiCandidateBudget();

 budget.reserve('a', candidates(5));

 const result = budget.reserve('a', []);

 assert.equal(result.accepted, true);
 assert.equal(result.profiles, 0);
 assert.equal(budget.diagnostics().sources, 0);
 assert.equal(budget.diagnostics().totalBytes, 2);

});

test('releasing unknown source is harmless', () => {

 const budget = createApiCandidateBudget();

 assert.equal(budget.release('unknown'), false);
 assert.equal(budget.diagnostics().totalBytes, 2);

});

test('released capacity becomes available again', () => {

 const budget = createApiCandidateBudget({
  maxRunProfiles: 5
 });

 budget.reserve('a', candidates(5));

 assert.equal(
  budget.reserve('b', candidates(5)).accepted,
  false
 );

 budget.release('a');

 assert.equal(
  budget.reserve('b', candidates(5)).accepted,
  true
 );

});

test('shares budget across concurrent asynchronous callers', async () => {

 const budget = createApiCandidateBudget({
  maxRunProfiles: 60
 });

 const results = await Promise.all(
  Array.from(
   { length: 10 },
   async (_, index) => {

    await Promise.resolve();

    return budget.reserve(
     'source-' + index,
     candidates(30)
    );

   }
  )
 );

 assert.equal(
  results.filter(item => item.accepted).length,
  2
 );

 assert.equal(
  budget.diagnostics().totalProfiles,
  60
 );

 assert.equal(
  budget.diagnostics().rejectedRunProfiles,
  8
 );

});

test('diagnostic snapshots cannot modify internal state', () => {

 const budget = createApiCandidateBudget();

 budget.reserve('a', candidates(3));

 const snapshot = budget.diagnostics();

 snapshot.totalProfiles = 999;
 snapshot.limits.maxRunProfiles = 999;

 const current = budget.diagnostics();

 assert.equal(current.totalProfiles, 3);
 assert.equal(current.limits.maxRunProfiles, 120);

});

test('does not mutate input candidates', () => {

 const budget = createApiCandidateBudget();

 const items = candidates(3);
 const original = JSON.stringify(items);

 budget.reserve('a', items);

 assert.equal(JSON.stringify(items), original);

});
