
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 detectEventArray,
 inferEventMapping
} from '../services/eventi/event-api-schema.service.js';

const event = {
 id: 127,
 eventTitle: 'Concerto',
 schedule: {
  startsAt: '2027-01-02T20:00:00+01:00',
  endsAt: '2027-01-02T23:00:00+01:00'
 },
 location: {
  city: 'Lecce',
  latitude: 40.35,
  longitude: 18.17,
  address: 'Piazza Sant Oronzo'
 },
 description: 'Evento musicale'
};

test('detects nested custom event fields', () => {
 const found = detectEventArray({
  results: [event]
 });

 assert.ok(found);
 assert.deepEqual(found.path, ['results']);
 assert.deepEqual(
  found.fieldMapping.fields.title,
  ['eventTitle']
 );
 assert.deepEqual(
  found.fieldMapping.fields.start,
  ['schedule', 'startsAt']
 );
});

test('detects geographical fields', () => {
 const mapping = inferEventMapping([event]);

 assert.deepEqual(
  mapping.fields.city,
  ['location', 'city']
 );
 assert.deepEqual(
  mapping.fields.latitude,
  ['location', 'latitude']
 );
 assert.deepEqual(
  mapping.fields.longitude,
  ['location', 'longitude']
 );
 assert.deepEqual(
  mapping.fields.address,
  ['location', 'address']
 );
});

test('detects event identifier and description', () => {
 const mapping = inferEventMapping([event]);

 assert.deepEqual(mapping.fields.externalId, ['id']);
 assert.deepEqual(mapping.fields.description, ['description']);
});

test('detects event end date', () => {
 const mapping = inferEventMapping([event]);

 assert.deepEqual(
  mapping.fields.end,
  ['schedule', 'endsAt']
 );
});

test('rejects invalid dates during discovery', () => {
 assert.equal(detectEventArray({
  data: [{
   title: 'Invalid event',
   startDate: '2027-02-30'
  }]
 }), null);
});

test('rejects unrelated arrays', () => {
 assert.equal(detectEventArray({
  products: [
   { id: 1, name: 'Product', price: 20 }
  ]
 }), null);
});

test('calculates field confidence', () => {
 const mapping = inferEventMapping([
  event,
  event,
  event,
  { id: 128 },
  { id: 129 }
 ]);

 assert.equal(mapping.confidence.title, 0.6);
 assert.equal(mapping.confidence.start, 0.6);
});

test('rejects mapping below minimum confidence', () => {
 assert.equal(inferEventMapping([
  event,
  { id: 128 },
  { id: 129 }
 ]), null);
});

test('ignores invalid geographic coordinates', () => {
 const mapping = inferEventMapping([{
  ...event,
  location: {
   latitude: 150,
   longitude: 250
  }
 }]);

 assert.equal(mapping.fields.latitude, undefined);
 assert.equal(mapping.fields.longitude, undefined);
});

test('preserves Italian event mapping', () => {
 const found = detectEventArray({
  data: [{
   id: 127,
   nome: 'Concerto',
   inizio: '01-01-2027 20:00',
   sede: {
    citta: 'Lecce'
   }
  }]
 });

 assert.deepEqual(found.fieldMapping.fields.title, ['nome']);
 assert.deepEqual(found.fieldMapping.fields.start, ['inizio']);
 assert.deepEqual(
  found.fieldMapping.fields.city,
  ['sede', 'citta']
 );
});

test('ignores unsafe JSON paths', () => {
 const payload = JSON.parse(
  '{"constructor":{"events":[{"title":"Concerto","startDate":"2027-01-01"}]}}'
 );

 assert.equal(detectEventArray(payload), null);
});

test('handles empty arrays safely', () => {
 assert.equal(inferEventMapping([]), null);
 assert.equal(detectEventArray({ data: [] }), null);
});
