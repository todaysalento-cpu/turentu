BEGIN;

DO $$
BEGIN
    -- Discovery: nessuna fonte viene autorizzata automaticamente.
    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'event_image_sources'
          AND column_name = 'discovery_abilitata'
    ) THEN
        ALTER TABLE public.event_image_sources
            ADD COLUMN discovery_abilitata BOOLEAN NOT NULL DEFAULT FALSE;
    END IF;

    -- Mantiene le autorizzazioni esistenti per l'estrazione eventi.
    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'event_image_sources'
          AND column_name = 'estrazione_eventi_abilitata'
    ) THEN
        ALTER TABLE public.event_image_sources
            ADD COLUMN estrazione_eventi_abilitata BOOLEAN NOT NULL DEFAULT FALSE;

        UPDATE public.event_image_sources
        SET estrazione_eventi_abilitata = ricerca_abilitata;
    END IF;

    -- Mantiene le autorizzazioni esistenti per la ricerca immagini.
    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'event_image_sources'
          AND column_name = 'estrazione_immagini_abilitata'
    ) THEN
        ALTER TABLE public.event_image_sources
            ADD COLUMN estrazione_immagini_abilitata BOOLEAN NOT NULL DEFAULT FALSE;

        UPDATE public.event_image_sources
        SET estrazione_immagini_abilitata = ricerca_abilitata;
    END IF;
END
$$;

COMMENT ON COLUMN public.event_image_sources.discovery_abilitata
    IS 'Autorizza la discovery periodica o mirata sulla fonte censita.';

COMMENT ON COLUMN public.event_image_sources.estrazione_eventi_abilitata
    IS 'Autorizza l''estrazione e l''aggiornamento degli eventi dalla fonte.';

COMMENT ON COLUMN public.event_image_sources.estrazione_immagini_abilitata
    IS 'Autorizza la ricerca e l''estrazione delle copertine dalla fonte.';

COMMIT;