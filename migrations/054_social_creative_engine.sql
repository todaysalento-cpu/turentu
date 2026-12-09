BEGIN;

-- social_templates esiste già dalla migrazione 052 e richiede anche body.
-- Estendiamo la tabella senza eliminare o sovrascrivere i campi legacy.
ALTER TABLE public.social_templates
  ADD COLUMN IF NOT EXISTS template_key text,
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS background_color text NOT NULL DEFAULT '#191919',
  ADD COLUMN IF NOT EXISTS accent_color text NOT NULL DEFAULT '#ff3036',
  ADD COLUMN IF NOT EXISTS text_color text NOT NULL DEFAULT '#ffffff',
  ADD COLUMN IF NOT EXISTS config jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

UPDATE public.social_templates
SET template_key = 'legacy-' || id::text
WHERE template_key IS NULL;

ALTER TABLE public.social_templates
  ALTER COLUMN template_key SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS social_templates_template_key_uidx
  ON public.social_templates(template_key);

INSERT INTO public.social_templates
  (template_key, name, body, category, background_color, accent_color, text_color, config)
VALUES
  ('event-general', 'Evento Turentu', 'Template editoriale generico per eventi Turentu', 'general', '#191919', '#ff3036', '#ffffff', '{"layout":"editorial"}'),
  ('event-music', 'Musica', 'Template editoriale per eventi musicali', 'music', '#191919', '#ff3036', '#ffffff', '{"layout":"editorial"}'),
  ('event-theatre', 'Teatro', 'Template editoriale per eventi teatrali', 'theatre', '#f3eee6', '#ff3036', '#191919', '{"layout":"editorial"}'),
  ('event-sport', 'Sport', 'Template grafico per eventi sportivi', 'sport', '#191919', '#ff3036', '#ffffff', '{"layout":"bold"}'),
  ('event-food', 'Food e sagre', 'Template editoriale per eventi food e sagre', 'food', '#f3eee6', '#ff3036', '#191919', '{"layout":"editorial"}'),
  ('event-festival', 'Festival', 'Template grafico per festival', 'festival', '#191919', '#ff3036', '#ffffff', '{"layout":"bold"}'),
  ('event-roundup', 'Rassegna eventi', 'Template riepilogativo di più eventi', 'roundup', '#191919', '#ff3036', '#ffffff', '{"layout":"list"}')
ON CONFLICT (template_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.social_creative_assets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  post_id bigint REFERENCES public.social_posts(id) ON DELETE SET NULL,
  event_id integer REFERENCES public.eventi(id) ON DELETE SET NULL,
  template_id bigint REFERENCES public.social_templates(id) ON DELETE SET NULL,
  format text NOT NULL CHECK (format IN ('square','portrait','story')),
  width integer NOT NULL,
  height integer NOT NULL,
  storage_path text NOT NULL,
  mime_type text NOT NULL DEFAULT 'image/png',
  status text NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','approved','rejected')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS social_creative_assets_event_idx
  ON public.social_creative_assets(event_id, created_at DESC);
CREATE INDEX IF NOT EXISTS social_creative_assets_post_idx
  ON public.social_creative_assets(post_id, created_at DESC);

COMMIT;
