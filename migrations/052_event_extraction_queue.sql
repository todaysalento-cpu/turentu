CREATE TABLE IF NOT EXISTS public.event_extraction_queue (
 source_id bigint PRIMARY KEY REFERENCES public.event_image_sources(id) ON DELETE CASCADE,
 domain text NOT NULL,
 pages text[] NOT NULL,
 payload jsonb NOT NULL,
 cursor_pos integer NOT NULL DEFAULT 0 CHECK (cursor_pos >= 0),
 extracted_at timestamptz NOT NULL DEFAULT now(),
 CHECK (jsonb_typeof(payload->'schede') = 'array')
);
