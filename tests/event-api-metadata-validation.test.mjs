
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 validateMetadataPath,
 validateFieldMapping,
 validateImageMapping,
 validateMappingConfidence,
 validateDiscoveryMetadata
} from '../services/eventi/event-api-metadata-validation.service.js';

const candidate = {
 path: ['data'],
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
 mappingConfidence: {
  title: 1,
  start: 1,
  city: 0.8
 },
 paginationConfig: {
  mode: 'unverified'
 }
};

test('accepts valid discovery metadata', () => {
 assert.deepEqual(
  validateDiscoveryMetadata(candidate),
  candidate
 );
});

test('accepts legacy candidates', () => {
 assert.deepEqual(
  validateDiscoveryMetadata({
   path: ['data']
  }),
  { path: ['data'] }
 );
});

test('accepts root array paths', () => {
 assert.deepEqual(
  validateMetadataPath([], {
   allowEmpty: true
  }),
  []
 );
});

test('rejects empty field paths', () => {
 assert.throws(
  () => validateMetadataPath([]),
  /API_METADATA_INVALID/
 );
});

test('rejects prototype pollution paths', () => {
 for (const key of [
  '__proto__',
  'constructor',
  'prototype'
 ]) {
  assert.throws(
   () => validateMetadataPath(['data', key]),
   /API_METADATA_INVALID/
  );
 }
});

test('rejects excessive path depth', () => {
 assert.throws(
  () => validateMetadataPath(
   Array(13).fill('data')
  ),
  /API_METADATA_INVALID/
 );
});

test('rejects oversized path keys', () => {
 assert.throws(
  () => validateMetadataPath([
   'a'.repeat(81)
  ]),
  /API_METADATA_INVALID/
 );
});

test('rejects unsafe path syntax', () => {
 for (const key of [
  'data.items',
  '../data',
  'data[0]',
  'https://example.org'
 ]) {
  assert.throws(
   () => validateMetadataPath([key]),
   /API_METADATA_INVALID/
  );
 }
});

test('rejects inconsistent array mapping', () => {
 assert.throws(
  () => validateFieldMapping(
   candidate.fieldMapping,
   ['other']
  ),
  /API_METADATA_INVALID/
 );
});

test('rejects unsupported event fields', () => {
 assert.throws(
  () => validateFieldMapping({
   arrayPath: ['data'],
   fields: {
    title: ['nome'],
    start: ['inizio'],
    password: ['secret']
   }
  }),
  /API_METADATA_INVALID/
 );
});

test('requires title and start mapping', () => {
 for (const fields of [
  { title: ['nome'] },
  { start: ['inizio'] },
  {}
 ]) {
  assert.throws(
   () => validateFieldMapping({
    arrayPath: ['data'],
    fields
   }),
   /API_METADATA_INVALID/
  );
 }
});

test('accepts empty image mapping', () => {
 assert.deepEqual(
  validateImageMapping({ paths: [] }),
  { paths: [] }
 );
});

test('deduplicates image paths', () => {
 assert.deepEqual(
  validateImageMapping({
   paths: [
    ['images'],
    ['images'],
    ['cover']
   ]
  }),
  {
   paths: [
    ['images'],
    ['cover']
   ]
  }
 );
});

test('rejects excessive image paths', () => {
 assert.throws(
  () => validateImageMapping({
   paths: Array.from(
    { length: 13 },
    (_, i) => [`image${i}`]
   )
  }),
  /API_METADATA_INVALID/
 );
});

test('rejects invalid mapping confidence', () => {
 for (const value of [
  -0.1,
  1.1,
  NaN,
  Infinity,
  '0.8'
 ]) {
  assert.throws(
   () => validateMappingConfidence({
    title: value
   }),
   /API_METADATA_INVALID/
  );
 }
});

test('rejects unsupported confidence fields', () => {
 assert.throws(
  () => validateMappingConfidence({
   unknown: 1
  }),
  /API_METADATA_INVALID/
 );
});

test('discovery cannot declare verified pagination', () => {
 for (const mode of [
  'page',
  'offset',
  'cursor',
  'single'
 ]) {
  assert.throws(
   () => validateDiscoveryMetadata({
    ...candidate,
    paginationConfig: { mode }
   }),
   /API_METADATA_INVALID/
  );
 }
});

test('strips unknown metadata and raw bodies', () => {
 const result = validateDiscoveryMetadata({
  ...candidate,
  body: 'raw response',
  headers: {
   authorization: 'secret'
  },
  requiresApproval: false,
  paginationConfig: {
   mode: 'unverified',
   nextUrl: 'https://other.example'
  }
 });

 assert.deepEqual(result, candidate);
});

test('rejects malformed metadata objects', () => {
 for (const value of [
  null,
  undefined,
  [],
  'invalid',
  123
 ]) {
  assert.throws(
   () => validateDiscoveryMetadata(value),
   /API_METADATA_INVALID/
  );
 }
});

test('validated metadata does not share mutable paths', () => {
 const input = JSON.parse(
  JSON.stringify(candidate)
 );

 const result = validateDiscoveryMetadata(input);

 result.path.push('other');
 result.fieldMapping.fields.title.push('other');
 result.imageMapping.paths[0].push('other');

 assert.deepEqual(input, candidate);
});
