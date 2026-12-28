BEGIN;
ALTER TABLE public.event_extraction_schedule
 ADD COLUMN IF NOT EXISTS frequency_hours integer CHECK (frequency_hours IN (1,3,6,12,24,48,168)),
 ADD COLUMN IF NOT EXISTS recent_runs jsonb NOT NULL DEFAULT '[]'::jsonb;
COMMIT;
