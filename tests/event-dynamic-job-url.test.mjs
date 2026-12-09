
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 validateDynamicJobUrl as validate
} from '../services/eventi/event-dynamic-job-url.service.js';

const HOST = 'regione.puglia.it';

const BASE =
 'https://regione.puglia.it/seguilestelle/';

test('accepts ordinary HTTPS URL', () => {

 assert.deepEqual(validate(BASE), {
  valid: true,
  status: 'VALID',
  navigationUrl: BASE
 });

});

test('preserves territorial fragment', () => {

 const url = BASE + '#comune-8';

 assert.equal(validate(url).navigationUrl, url);

});

test('preserves ordinary query parameters', () => {

 const url = BASE + '?lang=it&page=2#comune-8';

 assert.deepEqual(validate(url), {
  valid: true,
  status: 'VALID',
  navigationUrl: url
 });

});

test('accepts authorized hostname', () => {

 assert.equal(validate(BASE, {
  allowedHosts: [HOST]
 }).valid, true);

});

test('rejects unauthorized hostname', () => {

 assert.equal(validate(BASE, {
  allowedHosts: ['example.org']
 }).status, 'INVALID_NAVIGATION_URL');

});

test('rejects empty hostname allowlist', () => {

 assert.equal(validate(BASE, {
  allowedHosts: []
 }).valid, false);

});

test('rejects insecure HTTP', () => {

 assert.equal(
  validate('http://example.org/eventi').valid,
  false
 );

});

test('rejects URL credentials', () => {

 assert.equal(
  validate('https://user:pass@example.org/').valid,
  false
 );

});

test('rejects sensitive navigation fragment', () => {

 assert.equal(
  validate(BASE + '#token-123').valid,
  false
 );

});

test('rejects invalid input', () => {

 for (const value of [
  null, undefined, '', 123, {}, []
 ]) {

  assert.equal(validate(value).valid, false);

 }

});

test('rejects sensitive parameter names', () => {

 for (const name of [
  'auth',
  'token',
  'access_token',
  'secret',
  'password',
  'passwd',
  'credential',
  'api_key',
  'apikey',
  'session',
  'session_id',
  'signature',
  'email',
  'oauth',
  'cookie',
  'jwt',
  'access_key'
 ]) {

  const result = validate(
   BASE + '?' + name + '=test'
  );

  assert.equal(
   result.status,
   'SENSITIVE_QUERY_PARAMETER',
   name
  );

 }

});

test('rejects uppercase sensitive parameters', () => {

 assert.equal(
  validate(BASE + '?ACCESS_TOKEN=test').status,
  'SENSITIVE_QUERY_PARAMETER'
 );

});

test('rejects encoded sensitive parameter names', () => {

 assert.equal(
  validate(BASE + '?%74oken=test').status,
  'SENSITIVE_QUERY_PARAMETER'
 );

});

test('rejects bearer credentials in values', () => {

 assert.equal(
  validate(BASE + '?q=Bearer%20abc123').status,
  'SENSITIVE_QUERY_VALUE'
 );

});

test('rejects JWT-like query values', () => {

 assert.equal(
  validate(BASE + '?q=eyJhbGciOiJIUzI1NiJ9.abc123.xyz789').status,
  'SENSITIVE_QUERY_VALUE'
 );

});

test('rejects encoded control characters', () => {

 for (const value of [
  '%00', '%0A', '%0D', '%09', '%7F'
 ]) {

  assert.equal(
   validate(BASE + '?q=' + value).status,
   'SENSITIVE_QUERY_VALUE'
  );

 }

});

test('rejects duplicate query parameters', () => {

 assert.equal(
  validate(BASE + '?page=1&page=2').status,
  'DUPLICATE_QUERY_PARAMETER'
 );

});

test('rejects case-insensitive duplicates', () => {

 assert.equal(
  validate(BASE + '?page=1&PAGE=2').status,
  'DUPLICATE_QUERY_PARAMETER'
 );

});

test('rejects encoded duplicate parameter names', () => {

 assert.equal(
  validate(BASE + '?page=1&%70age=2').status,
  'DUPLICATE_QUERY_PARAMETER'
 );

});

test('rejects invalid parameter names', () => {

 for (const name of [
  'filter[]',
  'bad%20name',
  '%00name',
  ''
 ]) {

  assert.equal(
   validate(BASE + '?' + name + '=1').status,
   'INVALID_QUERY_PARAMETER'
  );

 }

});

test('accepts maximum parameter name length', () => {

 assert.equal(
  validate(BASE + '?' + 'a'.repeat(80) + '=1').valid,
  true
 );

});

test('rejects oversized parameter name', () => {

 assert.equal(
  validate(BASE + '?' + 'a'.repeat(81) + '=1').status,
  'INVALID_QUERY_PARAMETER'
 );

});

test('accepts maximum parameter value length', () => {

 assert.equal(
  validate(BASE + '?q=' + 'a'.repeat(256)).valid,
  true
 );

});

test('rejects oversized parameter value', () => {

 assert.equal(
  validate(BASE + '?q=' + 'a'.repeat(257)).status,
  'QUERY_VALUE_TOO_LONG'
 );

});

test('accepts maximum number of query parameters', () => {

 const query = Array.from(
  {length: 24},
  (_, i) => `p${i}=1`
 ).join('&');

 assert.equal(validate(BASE + '?' + query).valid, true);

});

test('rejects excessive query parameters', () => {

 const query = Array.from(
  {length: 25},
  (_, i) => `p${i}=1`
 ).join('&');

 assert.equal(
  validate(BASE + '?' + query).status,
  'TOO_MANY_QUERY_PARAMETERS'
 );

});

test('accepts ordinary territorial filters', () => {

 const query =
  '?city=lecce&province=LE&category=musica';

 assert.equal(
  validate(BASE + query).valid,
  true
 );

});

test('accepts date filters', () => {

 assert.equal(
  validate(
   BASE + '?date_from=2026-12-01&date_to=2026-12-31'
  ).valid,
  true
 );

});

test('accepts encoded ordinary text', () => {

 assert.equal(
  validate(BASE + '?q=musica%20dal%20vivo').valid,
  true
 );

});

test('rejected URL does not expose sensitive data', () => {

 const result = validate(
  BASE + '?token=PRIVATE_VALUE_123'
 );

 assert.equal(result.valid, false);
 assert.equal(result.navigationUrl, null);

 assert.ok(
  !JSON.stringify(result).includes('PRIVATE_VALUE_123')
 );

});
