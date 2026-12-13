
import {
 buildApiProfile
} from './event-api-profile.service.js';

import {
 verifyApiProfile
} from './event-api-profile-verification.service.js';

// V3.4.4D.2E.6
// Advanced API Profile Store
// Configuration integrity and concurrency protection

const PERMISSION_COLUMNS = new Set([
 'discovery_abilitata',
 'estrazione_eventi_abilitata'
]);

function assertPermission(permission) {
 if (!PERMISSION_COLUMNS.has(permission)) {
  throw new Error('INVALID_SOURCE_PERMISSION');
 }
}

// ==================================================
// NORMALIZE PROFILE REVISION
// ==================================================

function normalizeProfileRevision(value) {
 if (
  typeof value !== 'string' &&
  typeof value !== 'number' &&
  typeof value !== 'bigint'
 ) {
  return null;
 }

 if (
  typeof value === 'number' &&
  !Number.isSafeInteger(value)
 ) {
  return null;
 }

 const revision = String(value);

 if (
  !/^[1-9][0-9]{0,18}$/.test(revision) ||
  BigInt(revision) > 9223372036854775807n
 ) {
  return null;
 }

 return revision;
}

// ==================================================
// SAVE API PROFILE
// ==================================================

export async function saveApiProfile(
 db,
 sourceId,
 candidate,
 {
  permission = 'estrazione_eventi_abilitata'
 } = {}
) {
 assertPermission(permission);

 const { rows: [source] } = await db.query(
  `SELECT dominio
   FROM public.event_image_sources
   WHERE id = $1
    AND ${permission} IS TRUE`,
  [sourceId]
 );

 if (!source) {
  throw new Error(
   'API_PROFILE_SOURCE_NOT_FOUND'
  );
 }

 const p = buildApiProfile(
  candidate,
  source.dominio
 );

 const { rows: [row] } = await db.query(
  `INSERT INTO public.event_api_profiles AS existing (
    source_id,
    profile_key,
    config_hash,
    endpoint_url,
    query_params,
    field_mapping,
    pagination_config,
    image_mapping,
    quality_score
   )

   SELECT
    id,
    $2,
    $3,
    $4,
    $5::jsonb,
    $6::jsonb,
    $7::jsonb,
    $8::jsonb,
    $9

   FROM public.event_image_sources

   WHERE id = $1
    AND dominio = $10
    AND ${permission} IS TRUE

   ON CONFLICT (source_id, profile_key)

   DO UPDATE SET

    quality_score = CASE
     WHEN existing.config_hash =
          EXCLUDED.config_hash
     THEN EXCLUDED.quality_score
     ELSE existing.quality_score
    END,

    updated_at = CASE
     WHEN existing.config_hash =
          EXCLUDED.config_hash
     THEN NOW()
     ELSE existing.updated_at
    END

   RETURNING *`,

  [
   sourceId,
   p.profileKey,
   p.configHash,
   p.endpointUrl,
   JSON.stringify(p.queryParams),
   JSON.stringify(p.fieldMapping),
   JSON.stringify(p.paginationConfig),
   JSON.stringify(p.imageMapping),
   p.qualityScore,
   source.dominio
  ]
 );

 if (!row) {
  throw new Error(
   'API_PROFILE_SOURCE_CHANGED'
  );
 }

 return row;
}

// ==================================================
// VERIFY AND SAVE API PROFILE
// Solo estrazione eventi
// ==================================================

export async function verifyAndSaveApiProfile(
 db,
 id,
 {
  paginationConfig,
  fetchJson,
  maxPages = 40,
  maxRecords = 1000
 } = {}
) {
 const { rows: [stored] } = await db.query(
  `SELECT
    p.*,
    s.dominio AS source_domain

   FROM public.event_api_profiles p

   JOIN public.event_image_sources s
    ON s.id = p.source_id

   WHERE p.id = $1
    AND p.status = 'candidate'
    AND s.estrazione_eventi_abilitata IS TRUE`,
  [id]
 );

 if (!stored) {
  throw new Error(
   'API_PROFILE_NOT_VERIFIABLE'
  );
 }

 const candidate = {
  profileKey: stored.profile_key,
  configHash: stored.config_hash,
  endpointUrl: stored.endpoint_url,
  queryParams: stored.query_params,
  fieldMapping: stored.field_mapping,
  paginationConfig: stored.pagination_config,
  imageMapping: stored.image_mapping,
  qualityScore: stored.quality_score
 };

 const result = await verifyApiProfile({
  profile: candidate,
  domain: stored.source_domain,
  paginationConfig,
  fetchJson,
  maxPages,
  maxRecords
 });

 if (!result.verified) {
  return result;
 }

 const p = result.profile;

 const { rows: [updated] } = await db.query(
  `UPDATE public.event_api_profiles AS target

   SET

    config_hash = $2,

    field_mapping = $3::jsonb,

    pagination_config = $4::jsonb,

    image_mapping = $5::jsonb,

    verified_config_hash = $2,

    verified_at = NOW(),

    verification_diagnostics = $6::jsonb,

    approved_config_hash = NULL,

    approved_at = NULL,

    revision = target.revision + 1,

    updated_at = NOW()

   FROM public.event_image_sources AS source

   WHERE target.id = $1

    AND target.status = 'candidate'

    AND target.config_hash = $7

    AND target.revision = $8

    AND target.profile_key = $9

    AND target.source_id = source.id
    AND source.dominio = $10
    AND source.estrazione_eventi_abilitata IS TRUE
    AND target.source_id = $11

   RETURNING target.*`,

  [
   id,
   p.configHash,
   JSON.stringify(p.fieldMapping),
   JSON.stringify(p.paginationConfig),
   JSON.stringify(p.imageMapping),
   JSON.stringify(result.diagnostics),
   stored.config_hash,
   stored.revision,
   stored.profile_key,
   stored.source_domain,
   stored.source_id
  ]
 );

 if (!updated) {
  throw new Error(
   'API_PROFILE_VERIFICATION_STALE'
  );
 }

 return {
  verified: true,
  requiresApproval: true,
  profile: updated,
  diagnostics: result.diagnostics
 };
}

// ==================================================
// APPROVE API PROFILE
// Caller must enforce administrator authorization.
// Solo estrazione eventi.
// ==================================================

export async function approveApiProfile(
 db,
 id,
 {
  expectedConfigHash,
  expectedRevision
 } = {}
) {
 if (
  typeof expectedConfigHash !== 'string' ||
  !/^[a-f0-9]{64}$/.test(expectedConfigHash)
 ) {
  throw new Error(
   'API_PROFILE_APPROVAL_HASH_INVALID'
  );
 }

 const revision = normalizeProfileRevision(
  expectedRevision
 );

 if (revision === null) {
  throw new Error(
   'API_PROFILE_APPROVAL_REVISION_INVALID'
  );
 }

 const { rows } = await db.query(
  `UPDATE public.event_api_profiles AS target

   SET

    status = 'approved',

    approved_config_hash = target.config_hash,

    approved_at = NOW(),

    consecutive_failures = 0,

    revision = target.revision + 1,

    updated_at = NOW()

   FROM public.event_image_sources AS source

   WHERE target.id = $1

    AND target.status IN ('candidate','suspended')

    AND target.config_hash = $2

    AND target.revision = $3::bigint

    AND target.verified_config_hash =
        target.config_hash

    AND target.verified_at IS NOT NULL

    AND target.pagination_config->>'mode'
        IN ('page','offset','cursor','single')

    AND target.source_id = source.id

    AND source.estrazione_eventi_abilitata IS TRUE

    AND LOWER(source.dominio) =
        LOWER(
         split_part(
          split_part(target.endpoint_url, '/', 3),
          ':',
          1
         )
        )

   RETURNING target.*`,

  [
   id,
   expectedConfigHash,
   revision
  ]
 );

 return rows[0] ?? null;
}

// ==================================================
// RECORD API PROFILE RESULT
// Solo estrazione eventi.
// ==================================================

export async function recordApiProfileResult(
 db,
 id,
 outcome,
 {
  threshold = 3,
  expectedConfigHash,
  expectedRevision
 } = {}
) {
 if (
  ![
   'success',
   'failure',
   'rate_limited'
  ].includes(outcome) ||

  !Number.isInteger(threshold) ||

  threshold < 1 ||

  threshold > 100
 ) {
  throw new Error(
   'API_PROFILE_RESULT_INVALID'
  );
 }

 if (
  typeof expectedConfigHash !== 'string' ||
  !/^[a-f0-9]{64}$/.test(expectedConfigHash)
 ) {
  throw new Error(
   'API_PROFILE_RESULT_HASH_INVALID'
  );
 }

 const revision = normalizeProfileRevision(
  expectedRevision
 );

 if (revision === null) {
  throw new Error(
   'API_PROFILE_RESULT_REVISION_INVALID'
  );
 }

 const { rows } = await db.query(
  `UPDATE public.event_api_profiles AS target

   SET

    success_count = target.success_count +
     CASE
      WHEN $2 = 'success' THEN 1
      ELSE 0
     END,

    failure_count = target.failure_count +
     CASE
      WHEN $2 = 'failure' THEN 1
      ELSE 0
     END,

    consecutive_failures =
     CASE
      WHEN $2 = 'success' THEN 0
      WHEN $2 = 'failure'
       THEN target.consecutive_failures + 1
      ELSE target.consecutive_failures
     END,

    status =
     CASE
      WHEN $2 = 'failure'
       AND target.consecutive_failures + 1 >= $3
      THEN 'suspended'
      ELSE target.status
     END,

    revision = target.revision +
     CASE
      WHEN $2 = 'failure'
       AND target.consecutive_failures + 1 >= $3
      THEN 1
      ELSE 0
     END,

    last_success_at =
     CASE
      WHEN $2 = 'success' THEN NOW()
      ELSE target.last_success_at
     END,

    last_checked_at = NOW(),

    updated_at = NOW()

   FROM public.event_image_sources AS source

   WHERE target.id = $1

    AND target.status = 'approved'

    AND target.config_hash = $4

    AND target.revision = $5::bigint

    AND target.approved_config_hash =
        target.config_hash

    AND target.verified_config_hash =
        target.config_hash

    AND target.source_id = source.id

    AND source.estrazione_eventi_abilitata IS TRUE

    AND LOWER(source.dominio) =
        LOWER(
         split_part(
          split_part(target.endpoint_url, '/', 3),
          ':',
          1
         )
        )

   RETURNING target.*`,

  [
   id,
   outcome,
   threshold,
   expectedConfigHash,
   revision
  ]
 );

 return rows[0] ?? null;
}
