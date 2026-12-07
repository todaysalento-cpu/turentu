
BEGIN;

ALTER TABLE public.event_image_assets
    ADD COLUMN IF NOT EXISTS technical_score SMALLINT,
    ADD COLUMN IF NOT EXISTS aesthetic_score SMALLINT,
    ADD COLUMN IF NOT EXISTS quality_metrics JSONB,
    ADD COLUMN IF NOT EXISTS quality_status TEXT
        NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS quality_version TEXT,
    ADD COLUMN IF NOT EXISTS quality_analyzed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS original_sha256 TEXT;

ALTER TABLE public.event_image_candidates
    ADD COLUMN IF NOT EXISTS relevance_score SMALLINT,
    ADD COLUMN IF NOT EXISTS quality_score SMALLINT;

CREATE INDEX IF NOT EXISTS idx_event_assets_quality
    ON public.event_image_assets (technical_score DESC)
    WHERE technical_score IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_event_assets_original_hash
    ON public.event_image_assets (original_sha256);

CREATE INDEX IF NOT EXISTS idx_event_assets_quality_pending
    ON public.event_image_assets (id)
    WHERE quality_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_event_candidates_quality
    ON public.event_image_candidates
        (evento_id, quality_score DESC)
    WHERE quality_score IS NOT NULL;

ALTER TABLE public.event_image_candidates
    ADD COLUMN IF NOT EXISTS quality_status TEXT
        NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS quality_version TEXT,
    ADD COLUMN IF NOT EXISTS quality_analyzed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS quality_metrics JSONB;

CREATE TABLE IF NOT EXISTS public.event_cover_quality_jobs (
    id BIGSERIAL PRIMARY KEY,

    evento_id INTEGER NOT NULL
        REFERENCES public.eventi(id)
        ON DELETE CASCADE,

    immagine_url TEXT NOT NULL,

    quality_version TEXT NOT NULL,

    stato TEXT NOT NULL DEFAULT 'pending'
        CHECK (stato IN (
            'pending',
            'running',
            'completed',
            'error',
            'skipped'
        )),

    tentativi INTEGER NOT NULL DEFAULT 0,

    priorita INTEGER NOT NULL DEFAULT 0,

    errore TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,

    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (
        evento_id,
        immagine_url,
        quality_version
    )
);

CREATE INDEX IF NOT EXISTS idx_cover_quality_jobs_pending
    ON public.event_cover_quality_jobs (
        priorita DESC,
        next_attempt_at,
        id
    )
    WHERE stato = 'pending';

CREATE TABLE IF NOT EXISTS public.event_cover_quality_ai_usage (
    giorno DATE PRIMARY KEY,
    richieste INTEGER NOT NULL DEFAULT 0
        CHECK (richieste >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.event_cover_quality_results (
    evento_id INTEGER NOT NULL
        REFERENCES public.eventi(id)
        ON DELETE CASCADE,

    immagine_url TEXT NOT NULL,
    quality_version TEXT NOT NULL,
    original_sha256 TEXT,

    technical_score SMALLINT
        CHECK (technical_score BETWEEN 0 AND 100),

    aesthetic_score SMALLINT
        CHECK (aesthetic_score BETWEEN 0 AND 100),

    relevance_score SMALLINT
        CHECK (relevance_score BETWEEN 0 AND 100),

    quality_score SMALLINT
        CHECK (quality_score BETWEEN 0 AND 100),

    provisional_score SMALLINT
        CHECK (provisional_score BETWEEN 0 AND 100),

    coverage SMALLINT NOT NULL DEFAULT 0
        CHECK (coverage BETWEEN 0 AND 100),

    quality_status TEXT NOT NULL DEFAULT 'pending',
    quality_metrics JSONB,
    analyzed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (
        evento_id,
        immagine_url,
        quality_version
    )
);

CREATE INDEX IF NOT EXISTS idx_cover_quality_results_ranking
    ON public.event_cover_quality_results (
        quality_score DESC,
        evento_id
    )
    WHERE quality_score IS NOT NULL;
CREATE TABLE IF NOT EXISTS public.event_cover_candidate_quality_jobs (
    id BIGSERIAL PRIMARY KEY,

    candidate_id BIGINT NOT NULL
        REFERENCES public.event_image_candidates(id)
        ON DELETE CASCADE,

    quality_version TEXT NOT NULL,

    stato TEXT NOT NULL DEFAULT 'pending'
        CHECK (stato IN (
            'pending',
            'running',
            'completed',
            'error',
            'skipped'
        )),

    tentativi INTEGER NOT NULL DEFAULT 0,
    priorita INTEGER NOT NULL DEFAULT 0,
    errore TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE(candidate_id, quality_version)
);

CREATE INDEX IF NOT EXISTS idx_cover_candidate_quality_jobs_pending
ON public.event_cover_candidate_quality_jobs
(priorita DESC, next_attempt_at, id)
WHERE stato = 'pending';
ALTER TABLE public.event_image_sources
    ADD COLUMN IF NOT EXISTS analisi_qualita_abilitata
        BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.event_image_candidates
    ADD COLUMN IF NOT EXISTS technical_score SMALLINT,
    ADD COLUMN IF NOT EXISTS aesthetic_score SMALLINT,
    ADD COLUMN IF NOT EXISTS provisional_score SMALLINT,
    ADD COLUMN IF NOT EXISTS quality_coverage SMALLINT
        NOT NULL DEFAULT 0;
ALTER TABLE public.event_image_sources
    ADD COLUMN IF NOT EXISTS analisi_ai_abilitata
        BOOLEAN NOT NULL DEFAULT FALSE;
CREATE OR REPLACE FUNCTION public.reset_cover_quality_permissions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.download_abilitato IS NOT TRUE
       OR NEW.verificato_il IS NULL
       OR NULLIF(TRIM(NEW.licenza),'') IS NULL
       OR NULLIF(TRIM(NEW.condizioni_utilizzo),'') IS NULL
       OR NEW.licenza IS DISTINCT FROM OLD.licenza
       OR NEW.condizioni_utilizzo IS DISTINCT FROM OLD.condizioni_utilizzo
    THEN
        NEW.analisi_qualita_abilitata := FALSE;
        NEW.analisi_ai_abilitata := FALSE;
    END IF;

    IF NEW.analisi_qualita_abilitata IS NOT TRUE THEN
        NEW.analisi_ai_abilitata := FALSE;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reset_cover_quality_permissions
ON public.event_image_sources;

CREATE TRIGGER trg_reset_cover_quality_permissions
BEFORE UPDATE ON public.event_image_sources
FOR EACH ROW
EXECUTE FUNCTION public.reset_cover_quality_permissions();
ALTER TABLE public.event_image_assets
    ADD COLUMN IF NOT EXISTS perceptual_hash VARCHAR(16),
    ADD COLUMN IF NOT EXISTS perceptual_hash_version TEXT;

ALTER TABLE public.event_image_candidates
    ADD COLUMN IF NOT EXISTS perceptual_hash VARCHAR(16),
    ADD COLUMN IF NOT EXISTS perceptual_hash_version TEXT;

CREATE INDEX IF NOT EXISTS idx_event_assets_perceptual_hash
    ON public.event_image_assets (perceptual_hash)
    WHERE perceptual_hash IS NOT NULL;
COMMIT;
