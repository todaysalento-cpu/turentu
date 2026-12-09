
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 normalizeDynamicRenderUrl
} from '../services/eventi/event-dynamic-url.service.js';

const BASE = 'https://example.com/eventi/';

const preserve = {
 preserveFragment: true
};

test('default removes fragment', () => {
 assert.equal(
  normalizeDynamicRenderUrl(BASE + '#comune-8'),
  BASE
 );
});

test('explicit false removes fragment', () => {
 assert.equal(
  normalizeDynamicRenderUrl(
   BASE + '#comune-8',
   { preserveFragment: false }
  ),
  BASE
 );
});

test('preserves territorial fragment', () => {
 assert.equal(
  normalizeDynamicRenderUrl(
   BASE + '#comune-8',
   preserve
  ),
  BASE + '#comune-8'
 );
});

test('preserves simple navigation fragment', () => {
 assert.equal(
  normalizeDynamicRenderUrl(
   BASE + '#calendario',
   preserve
  ),
  BASE + '#calendario'
 );
});

test('preserves SPA navigation path', () => {
 assert.equal(
  normalizeDynamicRenderUrl(
   BASE + '#/eventi/lecce',
   preserve
  ),
  BASE + '#/eventi/lecce'
 );
});

test('preserves calendar navigation path', () => {
 assert.equal(
  normalizeDynamicRenderUrl(
   BASE + '#calendario/2026/12',
   preserve
  ),
  BASE + '#calendario/2026/12'
 );
});

test('different territories remain distinct', () => {
 assert.notEqual(
  normalizeDynamicRenderUrl(
   BASE + '#comune-7',
   preserve
  ),
  normalizeDynamicRenderUrl(
   BASE + '#comune-8',
   preserve
  )
 );
});

test('static URLs remain unchanged', () => {
 assert.equal(
  normalizeDynamicRenderUrl(BASE, preserve),
  BASE
 );
});

test('preserves existing query parameters', () => {
 const url = BASE + '?city_id=8#eventi';

 assert.equal(
  normalizeDynamicRenderUrl(url, preserve),
  url
 );
});

test('rejects HTTP URLs', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl(
   'http://example.com/eventi'
  ),
  /RENDER_URL_INVALID/
 );
});

test('rejects file protocol', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl(
   'file:///test.html'
  ),
  /RENDER_URL_INVALID/
 );
});

test('rejects embedded credentials', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl(
   'https://user:password@example.com/'
  ),
  /RENDER_URL_INVALID/
 );
});

test('rejects nonstandard ports', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl(
   'https://example.com:8443/eventi'
  ),
  /RENDER_URL_INVALID/
 );
});

test('rejects malformed URL', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl('invalid'),
  /RENDER_URL_INVALID/
 );
});

test('rejects non-string input', () => {
 for (const value of [null, undefined, 123, {}]) {
  assert.throws(
   () => normalizeDynamicRenderUrl(value),
   /RENDER_URL_INVALID/
  );
 }
});

test('rejects empty URL', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl(''),
  /RENDER_URL_INVALID/
 );
});

test('rejects oversized URL', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl(
   BASE + 'a'.repeat(4097)
  ),
  /RENDER_URL_INVALID/
 );
});

test('rejects oversized fragment', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl(
   BASE + '#' + 'a'.repeat(257),
   preserve
  ),
  /RENDER_FRAGMENT_TOO_LONG/
 );
});

test('accepts maximum fragment length', () => {
 const url = BASE + '#' + 'a'.repeat(256);

 assert.equal(
  normalizeDynamicRenderUrl(url, preserve),
  url
 );
});

test('rejects sensitive fragments', () => {
 for (const fragment of [
  'access_token=abc123',
  'token-abc123',
  'session-12345',
  'password-abc',
  'secret-abc',
  'oauth/callback',
  'login',
  'api-key-123',
  'credential-123',
  'signature-123',
  'email-abc'
 ]) {
  assert.throws(
   () => normalizeDynamicRenderUrl(
    BASE + '#' + fragment,
    preserve
   ),
   /RENDER_FRAGMENT_INVALID/
  );
 }
});

test('rejects encoded fragments', () => {
 assert.throws(
  () => normalizeDynamicRenderUrl(
   BASE + '#%74oken',
   preserve
  ),
  /RENDER_FRAGMENT_INVALID/
 );
});

test('rejects traversal segments', () => {
 for (const fragment of [
  '../eventi',
  '/eventi/../admin',
  '/eventi/./lecce'
 ]) {
  assert.throws(
   () => normalizeDynamicRenderUrl(
    BASE + '#' + fragment,
    preserve
   ),
   /RENDER_FRAGMENT_INVALID/
  );
 }
});

test('rejects unsupported fragment characters', () => {
 for (const fragment of [
  'city=8',
  'eventi?city=8',
  'eventi&city',
  'eventi;city',
  'eventi lecce'
 ]) {
  assert.throws(
   () => normalizeDynamicRenderUrl(
    BASE + '#' + fragment,
    preserve
   ),
   /RENDER_FRAGMENT_INVALID/
  );
 }
});

test('default safely discards sensitive fragment', () => {
 assert.equal(
  normalizeDynamicRenderUrl(
   BASE + '#access_token=abc123'
  ),
  BASE
 );
});

test('fragment preservation requires explicit true', () => {
 assert.equal(
  normalizeDynamicRenderUrl(
   BASE + '#comune-8',
   { preserveFragment: 'true' }
  ),
  BASE
 );
});

test('Regione Puglia territorial navigation', () => {
 const url =
  'https://regione.puglia.it/seguilestelle/#comune-8';

 assert.equal(
  normalizeDynamicRenderUrl(url, preserve),
  url
 );
});
