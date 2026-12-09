
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 inferImageMapping,
 extractMappedImages
} from '../services/eventi/event-api-image-mapping.service.js';

function extract(record) {
 const mapping = inferImageMapping([record]);
 return extractMappedImages(record, mapping);
}

test('detects direct image URLs', () => {
 assert.deepEqual(extract({
  image: 'https://example.com/event.jpg'
 }), ['https://example.com/event.jpg']);
});

test('detects Italian card images', () => {
 assert.deepEqual(extract({
  card_images: [
   'https://example.com/card.jpg'
  ]
 }), ['https://example.com/card.jpg']);
});

test('detects nested image objects', () => {
 assert.deepEqual(extract({
  image: {
   url: 'https://example.com/cover.jpg'
  }
 }), ['https://example.com/cover.jpg']);
});

test('detects nested media posters', () => {
 const record = {
  media: {
   poster: {
    src: 'https://example.com/poster.jpg'
   }
  }
 };

 const mapping = inferImageMapping([record]);

 assert.deepEqual(mapping.paths, [
  ['media', 'poster']
 ]);

 assert.deepEqual(
  extractMappedImages(record, mapping),
  ['https://example.com/poster.jpg']
 );
});

test('detects gallery objects', () => {
 assert.deepEqual(extract({
  gallery: [
   { url: 'https://example.com/a.jpg' },
   { url: 'https://example.com/b.jpg' }
  ]
 }), [
  'https://example.com/a.jpg',
  'https://example.com/b.jpg'
 ]);
});

test('detects featured images', () => {
 assert.deepEqual(extract({
  featured_image: {
   original: 'https://example.com/full.jpg'
  }
 }), ['https://example.com/full.jpg']);
});

test('deduplicates image candidates', () => {
 assert.deepEqual(extract({
  image: 'https://example.com/a.jpg',
  cover: 'https://example.com/a.jpg',
  gallery: [
   { url: 'https://example.com/a.jpg' }
  ]
 }), ['https://example.com/a.jpg']);
});

test('rejects unsafe URL formats', () => {
 assert.deepEqual(extract({
  images: [
   'http://example.com/a.jpg',
   'javascript:alert(1)',
   'data:image/png;base64,abc',
   'https://user:pass@example.com/a.jpg',
   'https://example.com:8443/a.jpg',
   'https://example.com/valid.jpg'
  ]
 }), ['https://example.com/valid.jpg']);
});

test('ignores unrelated URLs', () => {
 assert.deepEqual(extract({
  website: 'https://example.com/event',
  booking_url: 'https://example.com/tickets'
 }), []);
});

test('ignores unsafe mapping paths', () => {
 assert.deepEqual(extractMappedImages({}, {
  paths: [
   ['__proto__', 'image'],
   ['constructor', 'image'],
   ['prototype', 'image']
  ]
 }), []);
});

test('detects images with partial sample coverage', () => {
 const records = [
  { image: 'https://example.com/a.jpg' },
  { image: 'https://example.com/b.jpg' },
  {},
  {},
  {}
 ];

 assert.deepEqual(
  inferImageMapping(records).paths,
  [['image']]
 );
});

test('rejects mappings below minimum coverage', () => {
 const records = [
  { image: 'https://example.com/a.jpg' },
  {},
  {},
  {},
  {}
 ];

 assert.deepEqual(
  inferImageMapping(records).paths,
  []
 );
});

test('limits image candidates to thirty', () => {
 const record = {
  images: Array.from(
   { length: 100 },
   (_, i) => `https://example.com/${i}.jpg`
  )
 };

 assert.equal(extract(record).length, 30);
});

test('handles empty records and mappings', () => {
 assert.deepEqual(inferImageMapping([]), {
  paths: []
 });

 assert.deepEqual(
  extractMappedImages({}, {}),
  []
 );
});
