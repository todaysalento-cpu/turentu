
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 buildApiProfile
} from '../services/eventi/event-api-profile.service.js';

// V3.4.4D.2D.5.3
// Advanced API Profile Tests

const DOMAIN = 'example.org';

const URL =
 'https://example.org/api/eventi?app_code=78887';

function candidate(overrides = {}) {
 return {
  url: URL,
  path: ['data'],
  score: 0.9,

  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    externalId: ['id'],
    title: ['nome'],
    start: ['inizio'],
    end: ['fine'],
    city: ['sede', 'citta']
   }
  },

  imageMapping: {
   paths: [
    ['card_images'],
    ['hero_images']
   ]
  },

  paginationConfig: {
   mode: 'unverified'
  },

  ...overrides
 };
}

function build(overrides = {}) {
 return buildApiProfile(
  candidate(overrides),
  DOMAIN
 );
}

test('supports legacy API profiles', () => {
 const p = buildApiProfile({
  url: URL,
  path: ['data'],
  score: 0.9
 }, DOMAIN);

 assert.deepEqual(
  p.fieldMapping,
  { arrayPath: ['data'] }
 );

 assert.deepEqual(p.imageMapping, {});

 assert.deepEqual(
  p.paginationConfig,
  { mode: 'unverified' }
 );

 assert.match(p.profileKey, /^[a-f0-9]{64}$/);
 assert.match(p.configHash, /^[a-f0-9]{64}$/);
});

test('preserves advanced field mapping', () => {
 const c = candidate();
 const p = buildApiProfile(c, DOMAIN);

 assert.deepEqual(
  p.fieldMapping,
  c.fieldMapping
 );
});

test('preserves advanced image mapping', () => {
 const c = candidate();
 const p = buildApiProfile(c, DOMAIN);

 assert.deepEqual(
  p.imageMapping,
  c.imageMapping
 );
});

test('supports root JSON array profiles', () => {
 const p = build({
  path: [],
  fieldMapping: {
   arrayPath: [],
   fields: {
    externalId: ['id'],
    title: ['name'],
    start: ['startDate']
   }
  }
 });

 assert.deepEqual(
  p.fieldMapping.arrayPath,
  []
 );
});

test('supports empty image mapping', () => {
 const p = build({
  imageMapping: {
   paths: []
  }
 });

 assert.deepEqual(
  p.imageMapping,
  { paths: [] }
 );
});

test('rejects mismatched event array paths', () => {
 assert.throws(() => build({
  fieldMapping: {
   arrayPath: ['other'],
   fields: {
    title: ['nome'],
    start: ['inizio']
   }
  }
 }), /INVALID/);
});

test('rejects unsafe metadata paths', () => {
 for (const key of [
  '__proto__',
  'constructor',
  'prototype'
 ]) {
  assert.throws(() => build({
   fieldMapping: {
    arrayPath: ['data'],
    fields: {
     title: [key],
     start: ['inizio']
    }
   }
  }), /INVALID/);
 }
});

test('rejects unsupported event fields', () => {
 assert.throws(() => build({
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    title: ['nome'],
    start: ['inizio'],
    unknownField: ['unknown']
   }
  }
 }), /INVALID/);
});

test('rejects mapping without title', () => {
 assert.throws(() => build({
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    start: ['inizio']
   }
  }
 }), /INVALID/);
});

test('rejects mapping without start date', () => {
 assert.throws(() => build({
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    title: ['nome']
   }
  }
 }), /INVALID/);
});

test('rejects invalid image mapping', () => {
 assert.throws(() => build({
  imageMapping: {
   paths: [
    ['__proto__', 'image']
   ]
  }
 }), /INVALID/);
});

test('preserves unverified pagination status', () => {
 const p = build();

 assert.deepEqual(
  p.paginationConfig,
  { mode: 'unverified' }
 );
});

test('rejects unauthorized verified pagination', () => {
 for (const mode of [
  'page',
  'offset',
  'cursor',
  'single',
  'verified'
 ]) {
  assert.throws(() => build({
   paginationConfig: { mode }
  }), /API_PROFILE_PAGINATION_INVALID/);
 }
});

test('profile identity remains stable after mapping changes', () => {
 const a = build();

 const b = build({
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    externalId: ['id'],
    title: ['title'],
    start: ['startDate']
   }
  }
 });

 assert.equal(
  a.profileKey,
  b.profileKey
 );
});

test('configuration hash changes after field mapping changes', () => {
 const a = build();

 const b = build({
  fieldMapping: {
   arrayPath: ['data'],
   fields: {
    ...candidate().fieldMapping.fields,
    title: ['title']
   }
  }
 });

 assert.notEqual(
  a.configHash,
  b.configHash
 );
});

test('configuration hash changes after image mapping changes', () => {
 const a = build();

 const b = build({
  imageMapping: {
   paths: [
    ['poster'],
    ['gallery']
   ]
  }
 });

 assert.equal(
  a.profileKey,
  b.profileKey
 );

 assert.notEqual(
  a.configHash,
  b.configHash
 );
});

test('quality score does not change profile hashes', () => {
 const a = build({ score: 0.7 });
 const b = build({ score: 0.95 });

 assert.equal(a.qualityScore, 70);
 assert.equal(b.qualityScore, 95);

 assert.equal(
  a.profileKey,
  b.profileKey
 );

 assert.equal(
  a.configHash,
  b.configHash
 );
});

test('configuration hash ignores object property order', () => {
 const a = build();

 const b = build({
  fieldMapping: {
   fields: {
    city: ['sede', 'citta'],
    end: ['fine'],
    start: ['inizio'],
    title: ['nome'],
    externalId: ['id']
   },
   arrayPath: ['data']
  }
 });

 assert.equal(
  a.profileKey,
  b.profileKey
 );

 assert.equal(
  a.configHash,
  b.configHash
 );
});

test('territorial profiles retain distinct identities', () => {
 const a = build();

 const b = build({
  url: 'https://example.org/api/eventi?app_code=78886'
 });

 assert.notEqual(
  a.profileKey,
  b.profileKey
 );

 assert.notEqual(
  a.configHash,
  b.configHash
 );
});

test('excludes unrelated discovery metadata', () => {
 const a = build();

 const b = build({
  rawBody: {
   private: 'not persisted'
  },

  requiresApproval: false,

  mappingConfidence: {
   title: 0.95
  },

  sampleCount: 30,
  imageCoverage: 0.8
 });

 assert.deepEqual(a, b);

 assert.equal(
  Object.hasOwn(b, 'rawBody'),
  false
 );

 assert.equal(
  Object.hasOwn(b, 'requiresApproval'),
  false
 );

 assert.equal(
  Object.hasOwn(b, 'mappingConfidence'),
  false
 );
});
