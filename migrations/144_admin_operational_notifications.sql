BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE TABLE public.admin_operational_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_key text UNIQUE NOT NULL,
  kind text NOT NULL CHECK (kind IN ('private','popbus','shared','customer','driver','vehicle','document')),
  entity_id text NOT NULL,
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz
);
CREATE INDEX admin_operational_events_pending ON public.admin_operational_events(id) WHERE dispatched_at IS NULL;
CREATE TABLE public.admin_operational_preferences (
  admin_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('private','popbus','shared','customer','driver','vehicle','document')),
  email boolean NOT NULL DEFAULT true,
  push boolean NOT NULL DEFAULT true,
  PRIMARY KEY(admin_id,kind)
);
CREATE TABLE public.admin_operational_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES public.admin_operational_events(id),
  admin_id bigint NOT NULL,
  notification_id bigint NOT NULL,
  channel text NOT NULL CHECK(channel IN ('email','push')),
  attempts int NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','skipped','failed')),
  last_error text,
  finished_at timestamptz,
  UNIQUE(event_id,admin_id,channel)
);
CREATE INDEX admin_operational_deliveries_pending ON public.admin_operational_deliveries(next_attempt,id) WHERE status='pending';

-- No external I/O in booking/registration transactions. Fail open on notification-only errors.
CREATE FUNCTION public.capture_admin_operational_event() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE k text; entity text; msg text; unique_key text; j jsonb; prior jsonb;
BEGIN
  j := to_jsonb(NEW);
  IF TG_OP='UPDATE' THEN prior := to_jsonb(OLD); END IF;
  entity := j->>'id';
  CASE TG_TABLE_NAME
    WHEN 'utente' THEN
      CASE lower(btrim(j->>'tipo')) WHEN 'cliente' THEN k:='customer'; msg:='Nuovo cliente registrato'; WHEN 'autista' THEN k:='driver'; msg:='Nuovo autista registrato'; ELSE RETURN NEW; END CASE;
    WHEN 'pending' THEN
      IF lower(j->>'tipo_corsa') IN ('privata','privato','private') THEN k:='private'; msg:='Nuova richiesta Privata';
      ELSIF lower(j->>'tipo_corsa')='condivisa' THEN k:='shared'; msg:='Nuova richiesta Condivisa'; ELSE RETURN NEW; END IF;
    WHEN 'richieste_pop_bus' THEN k:='popbus'; msg:='Nuova richiesta PopBus';
    WHEN 'veicolo' THEN k:='vehicle'; msg:='Nuovo veicolo inserito';
    WHEN 'documenti_autista' THEN
      IF j->>'stato' IS DISTINCT FROM 'pending' THEN RETURN NEW; END IF;
      IF TG_OP='UPDATE' AND prior->>'url' IS NOT DISTINCT FROM j->>'url' AND prior->>'stato' IS NOT DISTINCT FROM j->>'stato' THEN RETURN NEW; END IF;
      k:='document'; entity:=j->>'autista_id'; msg:='Documentazione autista da verificare';
      -- distinguish actual replacement uploads, without storing document URLs in the outbox
      unique_key:=k||':'||entity||':'||coalesce(j->>'tipo','')||':'||md5(coalesce(j->>'url',''));
    ELSE RETURN NEW;
  END CASE;
  IF entity IS NULL THEN RETURN NEW; END IF;
  IF k IN ('private','shared','popbus') THEN
    -- Request persisted does not imply a verified card authorization. Never label it as such.
    msg:=msg||' #'||entity||' · posti: '||coalesce(j->>'posti_richiesti','—');
  ELSE msg:=msg||' #'||entity; END IF;
  INSERT INTO public.admin_operational_events(event_key,kind,entity_id,message)
    VALUES(coalesce(unique_key,k||':'||entity),k,entity,msg) ON CONFLICT(event_key) DO NOTHING;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Admin notification capture failed: % (%)', TG_TABLE_NAME, SQLSTATE;
  RETURN NEW;
END $$;

CREATE TRIGGER admin_event_user AFTER INSERT ON public.utente FOR EACH ROW EXECUTE FUNCTION public.capture_admin_operational_event();
CREATE TRIGGER admin_event_pending AFTER INSERT ON public.pending FOR EACH ROW EXECUTE FUNCTION public.capture_admin_operational_event();
CREATE TRIGGER admin_event_popbus AFTER INSERT ON public.richieste_pop_bus FOR EACH ROW EXECUTE FUNCTION public.capture_admin_operational_event();
CREATE TRIGGER admin_event_vehicle AFTER INSERT ON public.veicolo FOR EACH ROW EXECUTE FUNCTION public.capture_admin_operational_event();
CREATE TRIGGER admin_event_document AFTER INSERT OR UPDATE ON public.documenti_autista FOR EACH ROW EXECUTE FUNCTION public.capture_admin_operational_event();
COMMIT;
