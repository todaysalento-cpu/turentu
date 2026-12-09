
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApiProfile } from '../services/eventi/event-api-profile.service.js';

const domain = 'example.com';

function profile(query, path = ['data']) {
 return buildApiProfile({
  url: `https://${domain}/events?${query}`,
  path,
  score: 0.95
 }, domain);
}

test('accepts territorial parameters', () => {
 const p = profile('city=Lecce&region=Puglia&municipality_id=75');
 assert.equal(p.queryParams.city, 'Lecce');
 assert.equal(p.queryParams.region, 'Puglia');
 assert.equal(p.queryParams.municipality_id, '75');
});

test('accepts categories and language', () => {
 const p = profile('category=musica&locale=it_IT');
 assert.equal(p.queryParams.category, 'musica');
 assert.equal(p.queryParams.locale, 'it_IT');
});

test('accepts valid dates', () => {
 const p = profile('start_date=2026-12-08&end_date=2027-01-31');
 assert.equal(p.queryParams.start_date, '2026-12-08');
 assert.equal(p.queryParams.end_date, '2027-01-31');
});

test('rejects invalid calendar dates', () => {
 for (const date of ['2026-02-30', '2026-13-01', '2026-00-01']) {
  assert.throws(() => profile(`start_date=${date}`));
 }
});

test('pagination does not change profile identity', () => {
 const base = profile('city=Lecce');

 for (const query of [
  'city=Lecce&page=2',
  'city=Lecce&offset=100',
  'city=Lecce&cursor=abc123'
 ]) {
  assert.equal(profile(query).profileKey, base.profileKey);
 }
});

test('different territories produce different identities', () => {
 assert.notEqual(
  profile('city=Lecce').profileKey,
  profile('city=Brindisi').profileKey
 );
});

test('parameter order does not change identity', () => {
 assert.equal(
  profile('city=Lecce&region=Puglia').profileKey,
  profile('region=Puglia&city=Lecce').profileKey
 );
});

test('rejects sensitive and unknown parameters', () => {
 for (const query of [
  'token=abc',
  'api_key=abc',
  'password=abc',
  'session=123',
  'unknown=value'
 ]) {
  assert.throws(() => profile(query));
 }
});

test('rejects duplicate parameters including pagination', () => {
 for (const query of [
  'city=Lecce&city=Bari',
  'page=1&page=2',
  'offset=0&offset=10',
  'cursor=abc&cursor=def'
 ]) {
  assert.throws(() => profile(query));
 }
});

test('rejects invalid pagination values', () => {
 for (const query of [
  'limit=0',
  'limit=1001',
  'offset=-1',
  'page=abc',
  'per_page=99999'
 ]) {
  assert.throws(() => profile(query));
 }
});

test('rejects unsafe JSON paths', () => {
 for (const key of [
  '__proto__',
  'constructor',
  'prototype'
 ]) {
  assert.throws(() => profile('city=Lecce', ['data', key]));
 }
});

test('rejects oversized values', () => {
 assert.throws(() => profile('city=' + 'a'.repeat(81)));
 assert.throws(() => profile('cursor=' + 'a'.repeat(257)));
});

test('profile identity remains stable when mapping changes', () => {
 const a = profile('city=Lecce', ['data']);
 const b = profile('city=Lecce', ['results']);

 assert.equal(a.profileKey, b.profileKey);
 assert.notEqual(a.configHash, b.configHash);
});

test('pagination does not change configuration hash', () => {
 const a = profile('city=Lecce&page=1');
 const b = profile('city=Lecce&page=2');
 const c = profile('city=Lecce&cursor=abc123');

 assert.equal(a.configHash, b.configHash);
 assert.equal(a.configHash, c.configHash);
});

test('territorial changes modify both hashes', () => {
 const a = profile('city=Lecce');
 const b = profile('city=Brindisi');

 assert.notEqual(a.profileKey, b.profileKey);
 assert.notEqual(a.configHash, b.configHash);
});

test('quality score does not modify either hash', () => {
 const candidate = {
  url: 'https://example.com/events?city=Lecce',
  path: ['data'],
  score: 0.75
 };

 const a = buildApiProfile(candidate, domain);
 const b = buildApiProfile({
  ...candidate,
  score: 0.95
 }, domain);

 assert.equal(a.profileKey, b.profileKey);
 assert.equal(a.configHash, b.configHash);
 assert.notEqual(a.qualityScore, b.qualityScore);
});

test('both hashes use valid SHA-256 format', () => {
 const p = profile('city=Lecce');

 assert.match(p.profileKey, /^[0-9a-f]{64}$/);
 assert.match(p.configHash, /^[0-9a-f]{64}$/);
});

