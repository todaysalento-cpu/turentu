CREATE TABLE IF NOT EXISTS public.event_extraction_review (
 source_id bigint NOT NULL REFERENCES public.event_image_sources(id) ON DELETE CASCADE,
 external_ref text NOT NULL,
 payload jsonb NOT NULL,
 first_seen_at timestamptz NOT NULL DEFAULT now(),
 last_seen_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(source_id,external_ref)
);
