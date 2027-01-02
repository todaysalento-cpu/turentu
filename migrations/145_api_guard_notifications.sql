BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE public.admin_operational_events DROP CONSTRAINT admin_operational_events_kind_check;
ALTER TABLE public.admin_operational_events ADD CONSTRAINT admin_operational_events_kind_check CHECK (kind IN ('private','popbus','shared','customer','driver','vehicle','document','api_guard'));
ALTER TABLE public.admin_operational_preferences DROP CONSTRAINT admin_operational_preferences_kind_check;
ALTER TABLE public.admin_operational_preferences ADD CONSTRAINT admin_operational_preferences_kind_check CHECK (kind IN ('private','popbus','shared','customer','driver','vehicle','document','api_guard'));
CREATE TABLE public.api_guard_monitor_state (
  provider text PRIMARY KEY,
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
