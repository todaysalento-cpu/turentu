
BEGIN;

CREATE TABLE public.event_api_profiles (

 id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

 source_id BIGINT NOT NULL
 REFERENCES public.event_image_sources(id)
 ON DELETE CASCADE,

 profile_key VARCHAR(64) NOT NULL,
 config_hash VARCHAR(64) NOT NULL,

 endpoint_url TEXT NOT NULL,

 query_params JSONB NOT NULL,
 field_mapping JSONB NOT NULL,

 pagination_config JSONB NOT NULL
 DEFAULT '{"mode":"unverified"}',

 image_mapping JSONB NOT NULL DEFAULT '{}',

 quality_score SMALLINT NOT NULL
 CHECK (quality_score BETWEEN 0 AND 100),

status TEXT NOT NULL DEFAULT 'candidate',

 -- Technical verification

 verified_config_hash VARCHAR(64),
 verified_at TIMESTAMPTZ,

 verification_diagnostics JSONB
 NOT NULL DEFAULT '{}',

 -- Administrative approval

 approved_config_hash VARCHAR(64),
 approved_at TIMESTAMPTZ,

 -- Operational revision

 revision BIGINT NOT NULL DEFAULT 1
 CHECK (revision >= 1),

 -- Operational statistics

 success_count INTEGER NOT NULL DEFAULT 0,
 failure_count INTEGER NOT NULL DEFAULT 0,
 consecutive_failures INTEGER NOT NULL DEFAULT 0,

 last_success_at TIMESTAMPTZ,
 last_checked_at TIMESTAMPTZ,

 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

 UNIQUE(source_id, profile_key),

 CONSTRAINT event_api_profiles_counters_check
 CHECK (
  success_count >= 0
  AND failure_count >= 0
  AND consecutive_failures >= 0
  AND consecutive_failures <= failure_count
 ),

 CONSTRAINT event_api_profiles_json_objects_check
 CHECK (
  jsonb_typeof(query_params) = 'object'
  AND jsonb_typeof(field_mapping) = 'object'
  AND jsonb_typeof(pagination_config) = 'object'
  AND jsonb_typeof(image_mapping) = 'object'
  AND jsonb_typeof(verification_diagnostics) = 'object'
 ),

 CONSTRAINT event_api_profiles_key_check
 CHECK (
  profile_key ~ '^[0-9a-f]{64}$'
  AND config_hash ~ '^[0-9a-f]{64}$'

  AND (
   verified_config_hash IS NULL
   OR verified_config_hash ~ '^[0-9a-f]{64}$'
  )

  AND (
   approved_config_hash IS NULL
   OR approved_config_hash ~ '^[0-9a-f]{64}$'
  )
 ),

 CONSTRAINT event_api_profiles_endpoint_check
 CHECK (
  endpoint_url LIKE 'https://%'
  AND char_length(endpoint_url) <= 2048
 ),

 CONSTRAINT event_api_profiles_verification_check
 CHECK (
  (
   verified_config_hash IS NULL
   AND verified_at IS NULL
  )
  OR
  (
   verified_config_hash IS NOT NULL
   AND verified_at IS NOT NULL
   AND verified_config_hash = config_hash

   AND COALESCE(
    pagination_config->>'mode',
    ''
   ) IN ('page','offset','cursor','single')
  )
 ),

 CONSTRAINT event_api_profiles_approval_check
 CHECK (
  (
   approved_config_hash IS NULL
   AND approved_at IS NULL
  )
  OR
  (
   approved_config_hash IS NOT NULL
   AND approved_at IS NOT NULL
   AND verified_config_hash IS NOT NULL
   AND verified_at IS NOT NULL
   AND approved_config_hash = config_hash
   AND approved_config_hash = verified_config_hash
   AND approved_at >= verified_at
  )
 ),

 CONSTRAINT event_api_profiles_status_check
 CHECK (
  status <> 'approved'
  OR (
   approved_config_hash IS NOT NULL
   AND verified_config_hash IS NOT NULL
   AND approved_at IS NOT NULL
   AND verified_at IS NOT NULL
   AND approved_config_hash = config_hash
   AND verified_config_hash = config_hash
  )
 )

);

CREATE INDEX idx_event_api_profiles_source_status
 ON public.event_api_profiles(source_id,status);

COMMIT;
