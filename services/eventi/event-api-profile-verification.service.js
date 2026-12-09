
import { createHash } from 'node:crypto';

import {
 validateApiUrl
} from './event-api-url-validation.service.js';

import {
 validateFieldMapping,
 validateImageMapping
} from './event-api-metadata-validation.service.js';

import {
 normalizePaginationConfig
} from './event-api-pagination-config.service.js';

import {
 extractApiPages
} from './event-api-pagination.service.js';

// V3.4.4D.2D.5.4B
// API Profile Verification Engine

function canonical(value) {
 if (Array.isArray(value)) {
  return value.map(canonical);
 }

 if (value !== null && typeof value === 'object') {
  return Object.fromEntries(
   Object.keys(value)
    .sort()
    .map(key => [
     key,
     canonical(value[key])
    ])
  );
 }

 return value;
}

function hash(value) {
 return createHash('sha256')
  .update(JSON.stringify(value))
  .digest('hex');
}

function isObject(value) {
 return value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value);
}

function invalid(code) {
 throw new Error(code);
}

export async function verifyApiProfile({
 profile,
 domain,
 paginationConfig,
 fetchJson,
 maxPages = 40,
 maxRecords = 1000
} = {}) {

 // Validate the candidate profile.

 if (
  !isObject(profile) ||
  typeof domain !== 'string' ||
  !domain.trim()
 ) {
  invalid('API_VERIFICATION_PROFILE_INVALID');
 }

 if (
  typeof fetchJson !== 'function'
 ) {
  invalid('API_VERIFICATION_TRANSPORT_REQUIRED');
 }

 if (
  typeof profile.endpointUrl !== 'string' ||
  !isObject(profile.queryParams)
 ) {
  invalid('API_VERIFICATION_PROFILE_INVALID');
 }

 if (
  !Number.isInteger(profile.qualityScore) ||
  profile.qualityScore < 60 ||
  profile.qualityScore > 100
 ) {
  invalid('API_VERIFICATION_SCORE_INVALID');
 }

 // Validate endpoint and reconstruct its persistent URL.

 const endpoint = validateApiUrl(
  profile.endpointUrl,
  {
   allowedHosts: [domain],
   allowCursor: false
  }
 );

 if (
  endpoint.endpointUrl !== profile.endpointUrl ||
  Object.keys(endpoint.queryParams).length
 ) {
  invalid('API_VERIFICATION_ENDPOINT_INVALID');
 }

 const url = new URL(endpoint.endpointUrl);

 for (
  const [key, value] of
  Object.entries(profile.queryParams)
 ) {
  if (typeof value !== 'string') {
   invalid('API_VERIFICATION_PARAMS_INVALID');
  }

  url.searchParams.set(key, value);
 }

 const validated = validateApiUrl(
  url.href,
  {
   allowedHosts: [domain],
   allowCursor: false
  }
 );

 if (
  JSON.stringify(
   canonical(profile.queryParams)
  ) !== JSON.stringify(
   canonical(validated.queryParams)
  )
 ) {
  invalid('API_VERIFICATION_PARAMS_INVALID');
 }

 // Recalculate the stable profile identity.

 const profileKey = hash([
  validated.endpointUrl,
  validated.queryParams
 ]);

 if (profile.profileKey !== profileKey) {
  invalid('API_VERIFICATION_IDENTITY_MISMATCH');
 }
// Verify the integrity of the candidate configuration.

const candidateConfigHash = hash([
 validated.endpointUrl,
 validated.queryParams,
 canonical(profile.fieldMapping),
 canonical(profile.paginationConfig),
 canonical(profile.imageMapping)
]);

if (
 typeof profile.configHash !== 'string' ||
 !/^[a-f0-9]{64}$/.test(profile.configHash) ||
 profile.configHash !== candidateConfigHash
) {
 invalid('API_VERIFICATION_CONFIG_HASH_MISMATCH');
}

 // Validate the complete event mapping.

 const fieldMapping = validateFieldMapping(
  profile.fieldMapping
 );

 if (!fieldMapping.fields.externalId) {
  invalid('API_VERIFICATION_ID_MAPPING_REQUIRED');
 }

 // Legacy empty image mappings are normalized.

 const imageMapping =
  isObject(profile.imageMapping) &&
  Object.keys(profile.imageMapping).length === 0
   ? { paths: [] }
   : validateImageMapping(
      profile.imageMapping
     );

 // Pagination mode must be explicitly selected.

 if (
  !isObject(paginationConfig) ||
  typeof paginationConfig.mode !== 'string'
 ) {
  invalid('API_VERIFICATION_PAGINATION_REQUIRED');
 }

 const config = normalizePaginationConfig(
  paginationConfig
 );

 // Verification must start at the beginning.

 if (
  config.mode === 'offset' &&
  config.firstOffset !== 0
 ) {
  invalid('API_VERIFICATION_OFFSET_INVALID');
 }

 // Execute the universal pagination engine.
 // Detail enrichment is intentionally disabled.

 const result = await extractApiPages({
  url: validated.profileUrl,
  fetchJson,
  fieldMapping,
  imageMapping,
  paginationConfig: config,
  maxPages,
  maxRecords,
  maxDetails: 0
 });

 // Incomplete extractions cannot become operational.

 if (!result.complete) {
  return {
   verified: false,
   reason: 'INCOMPLETE_EXTRACTION',
   requiresApproval: true,

   diagnostics: {
    pages: result.pages,
    records: result.events.length,
    total: result.total,
    warnings: result.warnings
   }
  };
 }

 // An empty extraction is insufficient evidence
 // that the event mapping is operational.

 if (!result.events.length) {
  return {
   verified: false,
   reason: 'EMPTY_EXTRACTION',
   requiresApproval: true,

   diagnostics: {
    pages: result.pages,
    records: 0,
    total: result.total,
    warnings: result.warnings
   }
  };
 }
// Single-response verification requires explicit
// evidence of extraction completeness.

if (
 config.mode === 'single' &&
 (
  !Number.isSafeInteger(result.total) ||
  result.total < 1 ||
  result.total !== result.events.length
 )
) {
 return {
  verified: false,
  reason: 'SINGLE_COMPLETENESS_UNVERIFIED',
  requiresApproval: true,

  diagnostics: {
   pages: result.pages,
   records: result.events.length,
   total: result.total,
   warnings: [
    ...new Set([
     ...result.warnings,
     'SINGLE_TOTAL_REQUIRED'
    ])
   ]
  }
 };
}
 // Recalculate the operational configuration hash.

 const configHash = hash([
  validated.endpointUrl,
  validated.queryParams,
  canonical(fieldMapping),
  canonical(config),
  canonical(imageMapping)
 ]);

 // Technical verification is not approval.

 return {
  verified: true,
  requiresApproval: true,

  profile: {
   profileKey,
   configHash,

   endpointUrl: validated.endpointUrl,
   queryParams: validated.queryParams,

   fieldMapping,
   imageMapping,

   paginationConfig: config,

   qualityScore: profile.qualityScore
  },

  diagnostics: {
   pages: result.pages,
   records: result.events.length,
   total: result.total,
   warnings: result.warnings
  }
 };
}
