import { createHash } from 'node:crypto';
import { validateApiUrl } from './event-api-url-validation.service.js';
import {
 validateMetadataPath,
 validateFieldMapping,
 validateImageMapping
} from './event-api-metadata-validation.service.js';

// V3.4.4D.2D.5.2 — Advanced API Profile Engine

function canonical(value) {
 if (Array.isArray(value)) return value.map(canonical);
 if (value !== null && typeof value === 'object') {
  return Object.fromEntries(
   Object.keys(value).sort().map(key => [key, canonical(value[key])])
  );
 }
 return value;
}

export function buildApiProfile(candidate, domain) {
 if (!candidate || typeof candidate !== 'object' ||
     typeof domain !== 'string' || !domain.trim()) {
  throw new Error('API_PROFILE_URL_INVALID');
 }

 const { endpointUrl, queryParams } = validateApiUrl(candidate.url, {
  allowedHosts: [domain],
  allowCursor: true
 });

 let arrayPath;
 try {
  arrayPath = validateMetadataPath(candidate.path, { allowEmpty: true });
 } catch {
  throw new Error('API_PROFILE_PATH_INVALID');
 }

 if (!Number.isFinite(candidate.score) || candidate.score < 0.6 || candidate.score > 1) {
  throw new Error('API_PROFILE_SCORE_INVALID');
 }

 const fieldMapping = candidate.fieldMapping === undefined
  ? { arrayPath }
  : validateFieldMapping(candidate.fieldMapping, arrayPath);

 const imageMapping = candidate.imageMapping === undefined
  ? {}
  : validateImageMapping(candidate.imageMapping);

 // Discovery metadata cannot establish verified pagination.
 if (candidate.paginationConfig !== undefined && (
  !candidate.paginationConfig ||
  typeof candidate.paginationConfig !== 'object' ||
  Array.isArray(candidate.paginationConfig) ||
  candidate.paginationConfig.mode !== 'unverified'
 )) {
  throw new Error('API_PROFILE_PAGINATION_INVALID');
 }
 const paginationConfig = { mode: 'unverified' };

 // Preserve existing identity algorithm.
 const profileKey = createHash('sha256')
  .update(JSON.stringify([endpointUrl, queryParams]))
  .digest('hex');

 const configHash = createHash('sha256')
  .update(JSON.stringify([
   endpointUrl,
   queryParams,
   canonical(fieldMapping),
   canonical(paginationConfig),
   canonical(imageMapping)
  ]))
  .digest('hex');

 return {
  profileKey,
  configHash,
  endpointUrl,
  queryParams,
  fieldMapping,
  paginationConfig,
  imageMapping,
  qualityScore: Math.round(candidate.score * 100)
 };
}