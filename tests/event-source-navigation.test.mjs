
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 resolveEventSourceNavigation as resolve
} from '../services/eventi/event-source-navigation.service.js';

const BASE =
 'https://regione.puglia.it/seguilestelle/';

test('preserves territorial navigation fragment', () => {

 assert.deepEqual(resolve(BASE + '#comune-8'), {
  httpUrl: BASE,
  navigationUrl: BASE + '#comune-8',
  hostname: 'regione.puglia.it',
  fragment: '#comune-8',
  hasFragment: true
 });

});

test('handles URLs without fragments', () => {

 const result = resolve(BASE);

 assert.equal(result.httpUrl, BASE);
 assert.equal(result.navigationUrl, BASE);
 assert.equal(result.fragment, null);
 assert.equal(result.hasFragment, false);

});

test('separates different territories', () => {

 const lecce = resolve(BASE + '#comune-8');
 const brindisi = resolve(BASE + '#comune-7');

 assert.equal(lecce.httpUrl, brindisi.httpUrl);

 assert.notEqual(
  lecce.navigationUrl,
  brindisi.navigationUrl
 );

});

test('resolves relative fragments', () => {

 const result = resolve('#comune-8', {
  base: BASE
 });

 assert.equal(
  result.navigationUrl,
  BASE + '#comune-8'
 );

});

test('resolves relative paths', () => {

 const result = resolve('/eventi/#programma', {
  base: BASE
 });

 assert.equal(
  result.navigationUrl,
  'https://regione.puglia.it/eventi/#programma'
 );

});

test('preserves query parameters', () => {

 const result = resolve(
  BASE + '?lang=it#comune-8'
 );

 assert.equal(
  result.httpUrl,
  BASE + '?lang=it'
 );

 assert.equal(
  result.navigationUrl,
  BASE + '?lang=it#comune-8'
 );

});

test('accepts explicitly allowed hostname', () => {

 assert.ok(resolve(BASE, {
  allowedHosts: ['regione.puglia.it']
 }));

});

test('normalizes allowed hostnames', () => {

 assert.ok(resolve(BASE, {
  allowedHosts: [' Regione.Puglia.IT ']
 }));

});

test('accepts Set as hostname allowlist', () => {

 assert.ok(resolve(BASE, {
  allowedHosts: new Set(['regione.puglia.it'])
 }));

});

test('rejects unauthorized hostname', () => {

 assert.equal(resolve(BASE, {
  allowedHosts: ['example.org']
 }), null);

});

test('rejects empty hostname allowlist', () => {

 assert.equal(resolve(BASE, {
  allowedHosts: []
 }), null);

});

test('rejects deceptive subdomain', () => {

 assert.equal(resolve(
  'https://regione.puglia.it.example.org/eventi',
  { allowedHosts: ['regione.puglia.it'] }
 ), null);

});

test('rejects unauthorized absolute relative reference', () => {

 assert.equal(resolve('//example.org/eventi', {
  base: BASE,
  allowedHosts: ['regione.puglia.it']
 }), null);

});

test('rejects insecure HTTP', () => {

 assert.equal(
  resolve('http://regione.puglia.it/eventi'),
  null
 );

});

test('rejects unsupported protocols', () => {

 for (const url of [
  'javascript:alert(1)',
  'file:///test.html',
  'ftp://example.org/eventi',
  'data:text/html,test'
 ]) {

  assert.equal(resolve(url), null);

 }

});

test('rejects credentials in URL', () => {

 assert.equal(
  resolve('https://user:password@example.org/eventi'),
  null
 );

});

test('rejects nonstandard ports', () => {

 assert.equal(
  resolve('https://example.org:8443/eventi'),
  null
 );

});

test('rejects sensitive fragments', () => {

 for (const fragment of [
  '#token-123',
  '#login',
  '#password',
  '#session',
  '#api-key',
  '#oauth'
 ]) {

  assert.equal(resolve(BASE + fragment), null);

 }

});

test('rejects invalid fragment characters', () => {

 for (const fragment of [
  '#comune=8',
  '#comune?8',
  '#comune%208'
 ]) {

  assert.equal(resolve(BASE + fragment), null);

 }

});

test('rejects fragment path traversal', () => {

 assert.equal(
  resolve(BASE + '#eventi/../admin'),
  null
 );

});

test('rejects oversized fragments', () => {

 assert.equal(
  resolve(BASE + '#' + 'a'.repeat(257)),
  null
 );

});

test('rejects oversized URLs', () => {

 assert.equal(
  resolve(BASE + 'a'.repeat(4096)),
  null
 );

});

test('rejects invalid input', () => {

 for (const value of [
  null, undefined, 123, {}, [], '', ' '
 ]) {

  assert.equal(resolve(value), null);

 }

});

test('rejects relative URL without base', () => {

 assert.equal(resolve('#comune-8'), null);
 assert.equal(resolve('/eventi'), null);

});

test('accepts ordinary navigation fragments', () => {

 for (const fragment of [
  '#programma',
  '#eventi/lecce',
  '#comune-8',
  '#agenda_2026'
 ]) {

  const result = resolve(BASE + fragment);

  assert.ok(result);
  assert.equal(result.fragment, fragment);
  assert.equal(result.httpUrl, BASE);

 }

});

test('normalizes hostname casing', () => {

 const result = resolve(
  'https://REGIONE.PUGLIA.IT/seguilestelle/#comune-8'
 );

 assert.equal(result.hostname, 'regione.puglia.it');

 assert.equal(
  result.navigationUrl,
  BASE + '#comune-8'
 );

});
