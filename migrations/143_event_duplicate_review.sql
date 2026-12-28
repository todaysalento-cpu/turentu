BEGIN;
CREATE TABLE public.event_duplicate_review(
 id bigserial PRIMARY KEY, source_id bigint NOT NULL REFERENCES public.event_image_sources(id) ON DELETE CASCADE,
 ref text NOT NULL, candidate jsonb NOT NULL, authority jsonb NOT NULL,
 seen_at timestamptz NOT NULL DEFAULT now(), decision text CHECK(decision IN ('link','enrich','new')),
 target_id bigint, decided_at timestamptz, UNIQUE(source_id,ref)
);
CREATE INDEX event_duplicate_pending ON public.event_duplicate_review(source_id,id) WHERE decision IS NULL;
ALTER TABLE public.event_extraction_queue ADD COLUMN review_totals jsonb;
COMMIT;
