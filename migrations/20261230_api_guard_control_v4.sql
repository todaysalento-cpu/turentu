-- Additive, explicit migration. Initial state is intentionally disabled.
BEGIN;
CREATE TABLE IF NOT EXISTS public.api_guard_policy_v4 (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision bigint NOT NULL CHECK (revision >= 1),
  policy jsonb NOT NULL CHECK (jsonb_typeof(policy) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL
);
CREATE TABLE IF NOT EXISTS public.api_guard_policy_audit_v4 (
  revision bigint PRIMARY KEY,
  actor text NOT NULL,
  reason text NOT NULL,
  before_policy jsonb,
  after_policy jsonb NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
-- Row is initialized by the application-independent migration, disabled.
INSERT INTO public.api_guard_policy_v4(singleton,revision,policy,updated_by)
VALUES(true,1,'{
 "google":{"enabled":false,"warningPercent":80,"dailyMicroEur":0,"monthlyMicroEur":0,
 "rates":{"distance_matrix":0,"directions":0,"geocoding":0,"places_autocomplete":0,"places_details":0,"places_text_search":0,"places_nearby_search":0},
 "apiEnabled":{"distance_matrix":false,"directions":false,"geocoding":false,"places_autocomplete":false,"places_details":false,"places_text_search":false,"places_nearby_search":false},
 "apiCaps":{},"callerCaps":{},"blockedGroups":["ncc","pixel","backfill","diagnostics"]},
 "geoapify":{"enabled":false,"warningPercent":80,"dailyCredits":0,"monthlyCredits":0,"monthlyPlanMicroEur":null,
 "apiEnabled":{"autocomplete":false,"geocode":false,"reverse":false,"route":false},
 "apiCaps":{},"callerCaps":{},"blockedGroups":["ncc","pixel","backfill","diagnostics"]}
}'::jsonb,'migration') ON CONFLICT(singleton) DO NOTHING;
INSERT INTO public.api_guard_policy_audit_v4(revision,actor,reason,before_policy,after_policy)
SELECT revision,'migration','Initial disabled policy',NULL,policy
FROM public.api_guard_policy_v4 WHERE singleton=true AND revision=1
ON CONFLICT(revision) DO NOTHING;
COMMIT;
