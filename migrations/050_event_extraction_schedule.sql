
BEGIN;

CREATE TABLE IF NOT EXISTS public.event_extraction_schedule (
    source_id BIGINT PRIMARY KEY
        REFERENCES public.event_image_sources(id)
        ON DELETE CASCADE,

    enabled BOOLEAN NOT NULL DEFAULT FALSE,

    next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_started_at TIMESTAMPTZ,
    last_completed_at TIMESTAMPTZ,
    last_success_at TIMESTAMPTZ,

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN (
            'pending',
            'running',
            'completed',
            'partial',
            'rate_limited',
            'error',
            'disabled'
        )),

    consecutive_failures INTEGER NOT NULL DEFAULT 0
        CHECK (consecutive_failures >= 0),

    total_runs BIGINT NOT NULL DEFAULT 0,
    total_imported BIGINT NOT NULL DEFAULT 0,

    last_result JSONB NOT NULL DEFAULT '{}'::jsonb,

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS
    idx_event_extraction_schedule_due
ON public.event_extraction_schedule (
    next_run_at,
    source_id
)
WHERE enabled IS TRUE;

COMMIT;
