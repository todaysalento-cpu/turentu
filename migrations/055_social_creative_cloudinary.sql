BEGIN;

ALTER TABLE public.social_creative_assets
  ALTER COLUMN storage_path DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS image_url text,
  ADD COLUMN IF NOT EXISTS cloudinary_public_id text,
  ADD COLUMN IF NOT EXISTS sha256 text;

CREATE UNIQUE INDEX IF NOT EXISTS social_creative_assets_event_template_format_uidx
  ON public.social_creative_assets(event_id, template_id, format)
  WHERE event_id IS NOT NULL
    AND template_id IS NOT NULL
    AND status IN ('preview','approved');

CREATE INDEX IF NOT EXISTS social_creative_assets_cloudinary_idx
  ON public.social_creative_assets(cloudinary_public_id)
  WHERE cloudinary_public_id IS NOT NULL;

COMMIT;
