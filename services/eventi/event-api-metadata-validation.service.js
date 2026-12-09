
const BLOCKED_KEYS = new Set([
 '__proto__',
 'constructor',
 'prototype'
]);

const EVENT_FIELDS = new Set([
 'externalId',
 'title',
 'start',
 'end',
 'venue',
 'city',
 'address',
 'latitude',
 'longitude',
 'description',
 'category'
]);

function invalid() {
 throw new Error('API_METADATA_INVALID');
}

function isObject(value) {
 return value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value);
}

export function validateMetadataPath(
 path,
 { allowEmpty = false } = {}
) {
 if (
  !Array.isArray(path) ||
  path.length > 12 ||
  (!allowEmpty && !path.length)
 ) invalid();

 for (const key of path) {
  if (
   typeof key !== 'string' ||
   !/^[a-zA-Z0-9_-]{1,80}$/.test(key) ||
   BLOCKED_KEYS.has(key)
  ) invalid();
 }

 return [...path];
}

export function validateFieldMapping(
 mapping,
 expectedPath
) {
 if (!isObject(mapping)) invalid();

 const arrayPath = validateMetadataPath(
  mapping.arrayPath,
  { allowEmpty: true }
 );

 if (
  expectedPath !== undefined &&
  JSON.stringify(arrayPath) !==
   JSON.stringify(expectedPath)
 ) invalid();

 if (!isObject(mapping.fields)) invalid();

 const fields = {};

 for (
  const [key, path] of
  Object.entries(mapping.fields)
 ) {
  if (!EVENT_FIELDS.has(key)) invalid();

  fields[key] = validateMetadataPath(path);
 }

 if (!fields.title || !fields.start) {
  invalid();
 }

 return {
  arrayPath,
  fields
 };
}

export function validateImageMapping(mapping) {
 if (
  !isObject(mapping) ||
  !Array.isArray(mapping.paths) ||
  mapping.paths.length > 12
 ) invalid();

 const paths = [];
 const seen = new Set();

 for (const raw of mapping.paths) {
  const path = validateMetadataPath(raw);
  const key = JSON.stringify(path);

  if (seen.has(key)) continue;

  seen.add(key);
  paths.push(path);
 }

 return { paths };
}

export function validateMappingConfidence(
 confidence
) {
 if (!isObject(confidence)) invalid();

 const safe = {};

 for (
  const [key, value] of
  Object.entries(confidence)
 ) {
  if (
   !EVENT_FIELDS.has(key) ||
   !Number.isFinite(value) ||
   value < 0 ||
   value > 1
  ) invalid();

  safe[key] = value;
 }

 return safe;
}

export function validateDiscoveryMetadata(
 candidate
) {
 if (!isObject(candidate)) invalid();

 const path = validateMetadataPath(
  candidate.path,
  { allowEmpty: true }
 );

 const safe = { path };

 if (candidate.fieldMapping !== undefined) {
  safe.fieldMapping = validateFieldMapping(
   candidate.fieldMapping,
   path
  );
 }

 if (candidate.imageMapping !== undefined) {
  safe.imageMapping = validateImageMapping(
   candidate.imageMapping
  );
 }

 if (
  candidate.mappingConfidence !== undefined
 ) {
  safe.mappingConfidence =
   validateMappingConfidence(
    candidate.mappingConfidence
   );
 }

 if (
  candidate.paginationConfig !== undefined
 ) {
  const config = candidate.paginationConfig;

  if (
   !isObject(config) ||
   config.mode !== 'unverified'
  ) invalid();

  safe.paginationConfig = {
   mode: 'unverified'
  };
 }

 return safe;
}
