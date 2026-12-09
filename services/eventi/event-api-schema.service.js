
import { mapApiEvent } from './event-api-mapping.service.js';

const FIELD_ALIASES = {
 externalId: ['id', 'eventid', 'externalid', 'uuid'],
 title: ['nome', 'title', 'name', 'titolo', 'eventname', 'eventtitle'],
 start: ['inizio', 'startdate', 'start', 'datainizio', 'startsAt', 'beginDate'],
 end: ['fine', 'enddate', 'end', 'datafine', 'endsAt'],
 venue: ['venue', 'location', 'sede', 'luogo'],
 city: ['city', 'citta', 'comune', 'municipality', 'addresslocality'],
 address: ['address', 'indirizzo', 'streetaddress'],
 latitude: ['latitude', 'lat'],
 longitude: ['longitude', 'lng', 'lon'],
 description: ['description', 'descrizione', 'descriptionhtml'],
 category: ['category', 'categories', 'categoria', 'categorie']
};

const BLOCKED_KEYS = new Set([
 '__proto__', 'constructor', 'prototype'
]);

const normalize = value =>
 String(value).toLowerCase().replace(/[^a-z0-9]/g, '');

function validKey(key) {
 return typeof key === 'string'
  && /^[a-zA-Z0-9_-]{1,80}$/.test(key)
  && !BLOCKED_KEYS.has(key);
}

function collectFields(record) {
 const fields = [];
 let visited = 0;

 function walk(value, path, depth) {
  if (
   value == null ||
   depth > 4 ||
   visited >= 250
  ) return;

  visited++;

  if (typeof value !== 'object' || Array.isArray(value)) {
   fields.push({ path, value });
   return;
  }

  for (const [key, child] of Object.entries(value).slice(0, 60)) {
   if (validKey(key)) {
    walk(child, [...path, key], depth + 1);
   }
  }
 }

 walk(record, [], 0);
 return fields;
}

function validField(field, value) {
 if (field === 'start' || field === 'end') {
  return mapApiEvent({
   name: 'Validation',
   startDate: value
  }) !== null;
 }

 if (field === 'latitude' || field === 'longitude') {
  if (
   !['number', 'string'].includes(typeof value) ||
   String(value).trim() === ''
  ) return false;

  const n = Number(value);
  const max = field === 'latitude' ? 90 : 180;

  return Number.isFinite(n) && Math.abs(n) <= max;
 }

 if (field === 'externalId') {
  return (
   typeof value === 'string' && value.trim() !== ''
  ) || Number.isSafeInteger(value);
 }

 if (field === 'category' && Array.isArray(value)) {
  return value.length > 0;
 }

 return typeof value === 'string' && value.trim() !== '';
}

export function inferEventMapping(records) {
 if (!Array.isArray(records) || !records.length) {
  return null;
 }

 const sample = records.slice(0, 30);
 const votes = {};

 for (const record of sample) {
  const fields = collectFields(record);

  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
   const normalizedAliases = aliases.map(normalize);

   for (const entry of fields) {
    const key = normalize(entry.path.at(-1));

    if (!normalizedAliases.includes(key)) continue;
    if (!validField(field, entry.value)) continue;

    const pathKey = JSON.stringify(entry.path);

    votes[field] ??= new Map();

    const current = votes[field].get(pathKey) ?? {
     path: entry.path,
     hits: 0,
     priority: normalizedAliases.indexOf(key)
    };

    current.hits++;
    votes[field].set(pathKey, current);
   }
  }
 }

 const fields = {};
 const confidence = {};

 for (const [field, candidates] of Object.entries(votes)) {
  const ranked = [...candidates.values()].sort(
   (a, b) => b.hits - a.hits
    || a.path.length - b.path.length
    || a.priority - b.priority
  );

  const best = ranked[0];
  const score = best.hits / sample.length;

  if (score >= 0.6) {
   fields[field] = best.path;
   confidence[field] = score;
  }
 }

 if (!fields.title || !fields.start) return null;

 return { fields, confidence };
}

function readPath(record, path) {
 let value = record;

 for (const key of path) {
  if (
   !validKey(key) ||
   value == null ||
   typeof value !== 'object' ||
   !Object.hasOwn(value, key)
  ) return undefined;

  value = value[key];
 }

 return value;
}

export function detectEventArray(payload) {
 const candidates = [];
 let visited = 0;

 function walk(value, path, depth) {
  if (
   !value ||
   depth > 5 ||
   candidates.length >= 100 ||
   visited >= 1000
  ) return;

  visited++;

  if (Array.isArray(value)) {
   const mapping = inferEventMapping(value);
   if (!mapping) return;

   const sample = value.slice(0, 30);

   const hits = sample.filter(record =>
    validField('title', readPath(record, mapping.fields.title))
    && validField('start', readPath(record, mapping.fields.start))
   ).length;

   const score = hits / sample.length;

   if (score >= 0.6) {
    candidates.push({
     path,
     records: value,
     score,
     fieldMapping: {
      arrayPath: path,
      fields: mapping.fields
     },
     confidence: mapping.confidence
    });
   }

   return;
  }

  if (typeof value === 'object') {
   for (const [key, child] of Object.entries(value).slice(0, 100)) {
    if (validKey(key)) {
     walk(child, [...path, key], depth + 1);
    }
   }
  }
 }

 walk(payload, [], 0);

 candidates.sort(
  (a, b) => b.score - a.score
   || b.records.length - a.records.length
 );

 return candidates[0] ?? null;
}
