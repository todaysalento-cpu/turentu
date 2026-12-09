BEGIN;
ALTER TABLE public.social_posts ADD COLUMN event_id integer REFERENCES public.eventi(id) ON DELETE SET NULL, ADD COLUMN editorial_kind text, ADD COLUMN priority_score smallint CHECK(priority_score BETWEEN 0 AND 100), ADD COLUMN expires_at timestamptz, ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}';
CREATE INDEX social_posts_event_idx ON public.social_posts(event_id);
INSERT INTO public.social_rules(name,enabled,config) VALUES ('event_new',true,'{"days":30}'),('event_today',true,'{}'),('event_tomorrow',true,'{}'),('event_reminder',true,'{"days":[15,7,2]}');
COMMIT;
