ALTER TABLE public.event_image_sources
    ADD COLUMN IF NOT EXISTS pagine_anteprima_eventi text[];
