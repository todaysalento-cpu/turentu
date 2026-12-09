
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 mapConfiguredApiEvent,
 readApiField
} from '../services/eventi/event-api-mapping.service.js';

import {
 detectEventArray
} from '../services/eventi/event-api-schema.service.js';

const record = {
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
 description: 'Evento musicale',
 category: 'Musica'
};

const mapping = detectEventArray({
 results: [record]
}).fieldMapping;

test('maps automatically discovered event fields', () => {
 const e = mapConfiguredApiEvent(record, mapping);

 assert.equal(e.externalId, '127');
 assert.equal(e.title, 'Concerto');
 assert.equal(e.start, record.schedule.startsAt);
 assert.equal(e.end, record.schedule.endsAt);
});

test('maps geographic fields', () => {
 const e = mapConfiguredApiEvent(record, mapping);

 assert.equal(e.city, 'Lecce');
 assert.equal(e.address, 'Piazza Sant Oronzo');
 assert.equal(e.latitude, 40.35);
 assert.equal(e.longitude, 18.17);
});

test('maps categories and description', () => {
 const e = mapConfiguredApiEvent(record, mapping);

 assert.deepEqual(e.categories, ['Musica']);
 assert.equal(e.descriptionHtml, 'Evento musicale');
});

test('rejects invalid configured start date', () => {
 const e = mapConfiguredApiEvent({
  ...record,
  schedule: {
   startsAt: '2027-02-30'
  }
 }, mapping);

 assert.equal(e, null);
});

test('rejects missing configured title', () => {
 const e = mapConfiguredApiEvent({
  ...record,
  eventTitle: ''
 }, mapping);

 assert.equal(e, null);
});

test('rejects invalid coordinate pairs', () => {
 const e = mapConfiguredApiEvent({
  ...record,
  location: {
   ...record.location,
   latitude: 150
  }
 }, mapping);

 assert.equal(e.latitude, null);
 assert.equal(e.longitude, null);
});

test('marks date-only events for review', () => {
 const e = mapConfiguredApiEvent({
  ...record,
  schedule: {
   startsAt: '2027-01-02'
  }
 }, mapping);

 assert.equal(e.timeNeedsReview, true);
});

test('marks multi-day events for review', () => {
 const e = mapConfiguredApiEvent({
  ...record,
  schedule: {
   startsAt: '2027-01-02T20:00',
   endsAt: '2027-01-05T23:00'
  }
 }, mapping);

 assert.equal(e.timeNeedsReview, true);
});

test('rejects unsafe field paths', () => {
 for (const key of [
  '__proto__',
  'constructor',
  'prototype'
 ]) {
  assert.equal(
   readApiField(record, [key]),
   undefined
  );
 }
});

test('does not read inherited properties', () => {
 const inherited = Object.create({
  title: 'Inherited'
 });

 assert.equal(
  readApiField(inherited, ['title']),
  undefined
 );
});

test('preserves legacy mapping without configuration', () => {
 const e = mapConfiguredApiEvent({
  id: 1,
  nome: 'Concerto',
  inizio: '01-01-2027 20:00',
  sede: {
   citta: 'Lecce'
  }
 });

 assert.equal(e.title, 'Concerto');
 assert.equal(e.city, 'Lecce');
});

test('deduplicates configured categories', () => {
 const e = mapConfiguredApiEvent({
  ...record,
  category: [
   'Musica',
   'Musica',
   { name: 'Festival' }
  ]
 }, mapping);

 assert.deepEqual(e.categories, [
  'Musica',
  'Festival'
 ]);
});
