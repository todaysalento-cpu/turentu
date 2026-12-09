
import {
 validateApiUrl
} from './event-api-url-validation.service.js';

import {
 validateDiscoveryMetadata
} from './event-api-metadata-validation.service.js';

const MAX_CANDIDATES = 30;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_VALIDATION_BYTES = 512 * 1024;
const MIN_SCORE = 0.6;

function validRatio(value) {

 return Number.isFinite(value) &&
  value >= 0 &&
  value <= 1;

}

function recoverCandidatesInternal(
 candidates,
 {
  allowedHosts = [],
  metadataBudget = MAX_METADATA_BYTES
 } = {}
) {

 const recovered = [];

 const diagnostics = {
  received: 0,
  accepted: 0,
  rejected: 0,
  ignored: 0,
  bytes: 0,
  reasons: {}
 };

 function reject(reason) {

  diagnostics.rejected++;

  diagnostics.reasons[reason] =
   (diagnostics.reasons[reason] ?? 0) + 1;

 }

 if (!Array.isArray(candidates)) {

  return {
   candidates: recovered,
   diagnostics,
   status: 'INVALID_CANDIDATES'
  };

 }

 diagnostics.received = candidates.length;

 diagnostics.ignored = Math.max(
  0,
  candidates.length - MAX_CANDIDATES
 );

 for (
  const candidate of
  candidates.slice(0, MAX_CANDIDATES)
 ) {

  if (
   !candidate ||
   typeof candidate !== 'object' ||
   Array.isArray(candidate)
  ) {

   reject('INVALID_CANDIDATE');
   continue;

  }

  if (
   typeof candidate.url !== 'string' ||
   !candidate.url.trim() ||
   candidate.url.length > 2048
  ) {

   reject('INVALID_URL');
   continue;

  }

  let validatedUrl;

  try {

   validatedUrl = validateApiUrl(
    candidate.url,
    {
     allowedHosts,
     allowCursor: false
    }
   );

  } catch {

   reject('URL_VALIDATION_FAILED');
   continue;

  }

  if (
   !Number.isInteger(candidate.sampleCount) ||
   candidate.sampleCount < 1 ||
   candidate.sampleCount > 30
  ) {

   reject('INVALID_SAMPLE_COUNT');
   continue;

  }

  if (
   !validRatio(candidate.score) ||
   candidate.score < MIN_SCORE
  ) {

   reject('INVALID_SCORE');
   continue;

  }

  if (!validRatio(candidate.imageCoverage)) {

   reject('INVALID_IMAGE_COVERAGE');
   continue;

  }

  let metadata;

  try {

   metadata = validateDiscoveryMetadata(
    candidate
   );

  } catch {

   reject('INVALID_METADATA');
   continue;

  }

  const safe = {

   url: validatedUrl.safeUrl,

   endpointUrl: validatedUrl.endpointUrl,

   profileUrl: validatedUrl.profileUrl,

   queryParams: validatedUrl.queryParams,

   parameters: validatedUrl.parameters,

   sampleCount: candidate.sampleCount,

   score: candidate.score,

   imageCoverage: candidate.imageCoverage,

   ...metadata,

   paginationConfig: {
    mode: 'unverified'
   },

   requiresApproval: true

  };

  const bytes = Buffer.byteLength(
   JSON.stringify(safe),
   'utf8'
  );

  // Include JSON array separators and brackets.

  const projectedBytes =
   diagnostics.bytes +
   bytes +
   (recovered.length ? 1 : 2);

  if (projectedBytes > metadataBudget) {

   reject('METADATA_BUDGET_EXHAUSTED');
   continue;

  }

  recovered.push(safe);

  diagnostics.bytes = projectedBytes;
  diagnostics.accepted++;

 }

 return {

  candidates: recovered,

  diagnostics,

  status: 'COMPLETED'

 };

}

// Public recovery contract:
// retain the original 64 KB metadata limit.

export function recoverApiCandidates(
 candidates,
 {
  allowedHosts = []
 } = {}
) {

 return recoverCandidatesInternal(
  candidates,
  {
   allowedHosts,
   metadataBudget: MAX_METADATA_BYTES
  }
 );

}

function candidatePriority(candidate) {

 return [
  Number(Boolean(candidate.fieldMapping)),
  Number(Boolean(candidate.fieldMapping?.fields?.externalId)),
  candidate.score,
  candidate.sampleCount,
  candidate.imageCoverage
 ];

}

function compareCandidates(a, b) {

 const pa = candidatePriority(a);
 const pb = candidatePriority(b);

 for (let i = 0; i < pa.length; i++) {

  if (pa[i] !== pb[i]) {

   return pa[i] - pb[i];

  }

 }

 return 0;

}

function canonicalMetadata(value) {

 if (Array.isArray(value)) {

  return value.map(canonicalMetadata);

 }

 if (value !== null && typeof value === 'object') {

  return Object.fromEntries(
   Object.keys(value)
    .sort()
    .map(key => [
     key,
     canonicalMetadata(value[key])
    ])
  );

 }

 return value;

}

function mappingSignature(candidate) {

 return JSON.stringify(
  canonicalMetadata({
   path: candidate.path,
   fieldMapping: candidate.fieldMapping ?? null,
   imageMapping: candidate.imageMapping ?? null
  })
 );

}

export function deduplicateApiCandidates(
 candidates,
 { allowedHosts = [] } = {}
) {

 // V3.4.4G.6F.2:
 // Validate observations using a bounded
 // intermediate budget before deduplication.

 const recovered = recoverCandidatesInternal(
  candidates,
  {
   allowedHosts,
   metadataBudget: MAX_VALIDATION_BYTES
  }
 );

 const profiles = new Map();

 const diagnostics = {
  ...recovered.diagnostics,
  duplicates: 0,
  mappingConflicts: 0,
  replacements: 0,
  uniqueProfiles: 0,
  conflictProfiles: 0,
  profileConflicts: [],
  validatedProfiles: 0,
  budgetRejectedProfiles: 0,
  validationBytes: recovered.diagnostics.bytes,
  budgetLimit: MAX_METADATA_BYTES,
  validationBudgetLimit: MAX_VALIDATION_BYTES,
  outputBytes: 2
 };

 // Phase 1:
 // Deduplicate validated observations.

 for (const candidate of recovered.candidates) {

  const key = candidate.profileUrl;

  const signature = mappingSignature(candidate);

  const previous = profiles.get(key);

  if (!previous) {

   profiles.set(key, {

    candidate,

    signatures: new Set([signature]),

    order: profiles.size

   });

   continue;

  }

  diagnostics.duplicates++;

  if (!previous.signatures.has(signature)) {

   diagnostics.mappingConflicts++;

   previous.signatures.add(signature);

  }

  if (
   compareCandidates(
    candidate,
    previous.candidate
   ) > 0
  ) {

   previous.candidate = candidate;

   diagnostics.replacements++;

  }

 }

 diagnostics.validatedProfiles = profiles.size;

 // Phase 2:
 // Rank unique profiles by mapping completeness
 // and candidate quality.

 const ranked = [...profiles.entries()].sort(
  (a, b) =>
   compareCandidates(
    b[1].candidate,
    a[1].candidate
   ) ||
   a[1].order - b[1].order
 );

 // Phase 3:
 // Apply the final 64 KB budget
 // only to deduplicated profiles.

 const selected = [];

 let outputBytes = 2;

 for (const [profileUrl, profile] of ranked) {

  const candidate = profile.candidate;

  const bytes = Buffer.byteLength(
   JSON.stringify(candidate),
   'utf8'
  );

  const projectedBytes =
   outputBytes +
   bytes +
   (selected.length ? 1 : 0);

  if (projectedBytes > MAX_METADATA_BYTES) {

   diagnostics.budgetRejectedProfiles++;

   continue;

  }

  selected.push({
   profileUrl,
   profile
  });

  outputBytes = projectedBytes;

 }

 // Preserve the original discovery order
 // after applying quality-based selection.

 selected.sort(
  (a, b) =>
   a.profile.order - b.profile.order
 );

 const unique = selected.map(
  item => item.profile.candidate
 );

 // Phase 4:
 // Preserve conflict diagnostics for all
 // validated profiles, including those
 // excluded by the final metadata budget.

 const profileConflicts = [];

 for (const [profileUrl, profile] of profiles) {

  const signatureCount = profile.signatures.size;

  if (signatureCount > 1) {

   diagnostics.conflictProfiles++;

   profileConflicts.push({

    profileUrl,

    distinctMappings: signatureCount,

    selectedScore: profile.candidate.score,

    selectedSampleCount: profile.candidate.sampleCount,

    selectedImageCoverage: profile.candidate.imageCoverage,

    requiresReview: true

   });

  }

 }

 diagnostics.uniqueProfiles = unique.length;

 diagnostics.profileConflicts = profileConflicts;

 diagnostics.outputBytes = Buffer.byteLength(
  JSON.stringify(unique),
  'utf8'
 );

 return {

  status: recovered.status,

  candidates: unique,

  diagnostics

 };

}
