
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 validateApiUrl,
 validateApiParam,
 isTransientApiParam,
 isCursorApiParam
} from '../services/eventi/event-api-url-validation.service.js';

const base = 'https://example.org/api/events';

test('accepts public HTTPS endpoints', () => {
 const result = validateApiUrl(base);

 assert.equal(result.endpointUrl, base);
 assert.deepEqual(result.queryParams, {});
});

test('accepts territorial identifiers', () => {
 const result = validateApiUrl(
  base + '?app_code=78887&city_id=12&province_id=75'
 );

 assert.deepEqual(result.queryParams, {
  app_code: '78887',
  city_id: '12',
  province_id: '75'
 });
});

test('accepts territorial text filters', () => {
 const result = validateApiUrl(
  base + '?city=Santa%20Maria%20di%20Leuca&region=Puglia'
 );

 assert.equal(
  result.queryParams.city,
  'Santa Maria di Leuca'
 );

 assert.equal(result.queryParams.region, 'Puglia');
});

test('accepts category filters', () => {
 const result = validateApiUrl(
  base + '?category=Musica&category_id=5'
 );

 assert.equal(result.queryParams.category, 'Musica');
 assert.equal(result.queryParams.category_id, '5');
});

test('accepts valid date filters', () => {
 const result = validateApiUrl(
  base + '?start_date=2027-01-01&end_date=2027-12-31'
 );

 assert.equal(
  result.queryParams.start_date,
  '2027-01-01'
 );
});

test('rejects invalid calendar dates', () => {
 for (const date of [
  '2027-02-29',
  '2027-13-01',
  '2027-04-31',
  '01-01-2027'
 ]) {
  assert.throws(
   () => validateApiUrl(
    base + '?start_date=' + date
   ),
   /API_PROFILE_PARAMS_INVALID/
  );
 }
});

test('accepts leap year dates', () => {
 assert.equal(
  validateApiParam('start_date', '2028-02-29'),
  true
 );
});

test('accepts language parameters', () => {
 for (const value of ['it', 'en', 'it-IT', 'en_US']) {
  assert.equal(
   validateApiParam('lang', value),
   true
  );
 }
});

test('supports page aliases', () => {
 for (const key of [
  'page',
  'page_number',
  'pageNumber'
 ]) {
  assert.equal(validateApiParam(key, '2'), true);
  assert.equal(isTransientApiParam(key), true);
 }
});

test('supports offset aliases', () => {
 for (const key of [
  'offset',
  'skip',
  'start'
 ]) {
  assert.equal(validateApiParam(key, '20'), true);
  assert.equal(isTransientApiParam(key), true);
 }
});

test('supports page size aliases', () => {
 for (const key of [
  'limit',
  'per_page',
  'page_size',
  'pageSize',
  'take'
 ]) {
  assert.equal(validateApiParam(key, '50'), true);
  assert.equal(isTransientApiParam(key), false);
 }
});

test('rejects invalid pagination numbers', () => {
 for (const value of [
  '-1',
  '1.5',
  'abc',
  '9999999999'
 ]) {
  assert.equal(
   validateApiParam('page', value),
   false
  );
 }
});

test('enforces page size limits', () => {
 assert.equal(validateApiParam('limit', '0'), false);
 assert.equal(validateApiParam('limit', '1'), true);
 assert.equal(validateApiParam('limit', '1000'), true);
 assert.equal(validateApiParam('limit', '1001'), false);
});

test('removes transient pagination from profile URL', () => {
 const result = validateApiUrl(
  base + '?app_code=78887&page=2&limit=20'
 );

 assert.deepEqual(result.queryParams, {
  app_code: '78887',
  limit: '20'
 });

 assert.equal(
  new URL(result.profileUrl).searchParams.has('page'),
  false
 );

 assert.equal(
  new URL(result.safeUrl).searchParams.get('page'),
  '2'
 );
});

test('rejects cursors by default', () => {
 for (const key of [
  'cursor',
  'page_token',
  'pageToken'
 ]) {
  assert.equal(isCursorApiParam(key), true);

  assert.throws(
   () => validateApiUrl(
    base + '?' + key + '=abc123'
   ),
   /API_PROFILE_PARAMS_INVALID/
  );
 }
});

test('never retains allowed cursor values', () => {
 for (const key of [
  'cursor',
  'page_token',
  'pageToken'
 ]) {
  const result = validateApiUrl(
   base + '?app_code=78887&' + key + '=opaque123',
   { allowCursor: true }
  );

  assert.equal(
   JSON.stringify(result).includes('opaque123'),
   false
  );

  assert.equal(
   result.parameters.includes(key),
   false
  );
 }
});

test('rejects unsafe cursor syntax', () => {
 for (const value of [
  'https://other.example',
  '../private',
  'a b',
  'x'.repeat(257)
 ]) {
  assert.equal(
   validateApiParam(
    'cursor',
    value,
    { allowCursor: true }
   ),
   false
  );
 }
});

test('rejects sensitive parameters', () => {
 for (const key of [
  'token',
  'api_key',
  'password',
  'authorization',
  'session',
  'signature',
  'email',
  'user'
 ]) {
  assert.throws(
   () => validateApiUrl(
    base + '?' + key + '=123'
   ),
   /API_PROFILE_PARAMS_INVALID/
  );
 }
});

test('rejects unknown parameters', () => {
 assert.throws(
  () => validateApiUrl(base + '?unknown=123'),
  /API_PROFILE_PARAMS_INVALID/
 );
});

test('rejects duplicate parameters', () => {
 for (const query of [
  'page=1&page=2',
  'city_id=1&city_id=2',
  'app_code=1&app_code=1'
 ]) {
  assert.throws(
   () => validateApiUrl(base + '?' + query),
   /API_PROFILE_PARAMS_INVALID/
  );
 }
});

test('enforces exact allowed hosts', () => {
 assert.doesNotThrow(
  () => validateApiUrl(base, {
   allowedHosts: ['EXAMPLE.ORG']
  })
 );

 for (const hosts of [
  [],
  ['other.example'],
  ['org']
 ]) {
  assert.throws(
   () => validateApiUrl(base, {
    allowedHosts: hosts
   }),
   /API_PROFILE_URL_INVALID/
  );
 }
});

test('rejects unsafe URL forms', () => {
 for (const url of [
  'http://example.org/api/events',
  'https://user:pass@example.org/api/events',
  'https://example.org:8443/api/events',
  base + '#fragment',
  'not-a-url'
 ]) {
  assert.throws(
   () => validateApiUrl(url),
   /API_PROFILE_URL_INVALID/
  );
 }
});

test('rejects sensitive endpoint paths', () => {
 for (const path of [
  '/api/login',
  '/api/auth/events',
  '/api/session',
  '/api/analytics',
  '/api/token'
 ]) {
  assert.throws(
   () => validateApiUrl(
    'https://example.org' + path
   ),
   /API_PROFILE_URL_INVALID/
  );
 }
});

test('rejects oversized URLs', () => {
 assert.throws(
  () => validateApiUrl(
   'https://example.org/' + 'a'.repeat(2100)
  ),
  /API_PROFILE_URL_INVALID/
 );
});

test('normalizes persistent parameter order', () => {
 const a = validateApiUrl(
  base + '?city_id=10&app_code=78887'
 );

 const b = validateApiUrl(
  base + '?app_code=78887&city_id=10'
 );

 assert.equal(a.profileUrl, b.profileUrl);
 assert.deepEqual(a.queryParams, b.queryParams);
});

test('preserves distinct territorial profiles', () => {
 const a = validateApiUrl(
  base + '?app_code=78887'
 );

 const b = validateApiUrl(
  base + '?app_code=78886'
 );

 assert.notEqual(a.profileUrl, b.profileUrl);
});

test('rejects oversized parameter values', () => {
 assert.equal(
  validateApiParam('city', 'a'.repeat(81)),
  false
 );

 assert.equal(
  validateApiParam('app_code', '1'.repeat(13)),
  false
 );
});
