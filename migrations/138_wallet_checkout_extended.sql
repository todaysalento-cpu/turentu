
-- Extended Wallet checkout: TEST-only staged requests, no operational capture.
BEGIN;
CREATE TABLE public.wallet_checkout_extended (
 id uuid PRIMARY KEY,
 cliente_id integer NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
 idempotency_key uuid NOT NULL,
 request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
 tipo text NOT NULL CHECK(tipo IN ('privata','condivisa','popbus')),
 ar boolean NOT NULL,
 ar_group_id uuid UNIQUE REFERENCES public.ar_gruppi(id) ON DELETE RESTRICT,
 riserva_id uuid NOT NULL UNIQUE,
 importo_cents bigint NOT NULL CHECK(importo_cents BETWEEN 50 AND 9007199254740991),
 servizio text GENERATED ALWAYS AS (CASE WHEN ar THEN 'viaggi_ar'::text ELSE 'shared_single'::text END) STORED,
 riferimento text GENERATED ALWAYS AS (id::text) STORED,
 tratte jsonb NOT NULL CHECK(jsonb_typeof(tratte)='array'),
 stato text NOT NULL DEFAULT 'riservata' CHECK(stato IN ('riservata','rilasciata')),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 closed_at timestamptz,
 UNIQUE(cliente_id,idempotency_key),
 CHECK((ar AND ar_group_id=id AND jsonb_array_length(tratte)=2) OR (NOT ar AND tipo='condivisa' AND ar_group_id IS NULL AND jsonb_array_length(tratte)=1)),
 CHECK((stato='riservata' AND closed_at IS NULL) OR (stato='rilasciata' AND closed_at IS NOT NULL)),
 FOREIGN KEY(riserva_id,cliente_id,servizio,riferimento,importo_cents)
 REFERENCES public.wallet_riserve(id,utente_id,servizio,riferimento_id,importo_cents) ON DELETE RESTRICT
);
CREATE INDEX wallet_extended_active_expiry ON public.wallet_checkout_extended(expires_at) WHERE stato='riservata';
CREATE FUNCTION public.wallet_extended_assert(sid uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE w public.wallet_checkout_extended%ROWTYPE; r public.wallet_riserve%ROWTYPE; p public.ar_pagamenti%ROWTYPE; g public.ar_gruppi%ROWTYPE;
BEGIN
 SELECT * INTO w FROM public.wallet_checkout_extended WHERE id=sid;
 IF NOT FOUND THEN RAISE EXCEPTION 'WALLET_EXTENDED_SESSION_MISSING'; END IF;
 SELECT * INTO r FROM public.wallet_riserve WHERE id=w.riserva_id;
 IF NOT FOUND OR r.utente_id<>w.cliente_id OR r.importo_cents<>w.importo_cents OR r.catturato_cents<>0 OR r.stato<>w.stato THEN
   RAISE EXCEPTION 'WALLET_EXTENDED_RESERVATION_INVALID';
 END IF;
 IF w.ar THEN
   SELECT * INTO p FROM public.ar_pagamenti WHERE ar_group_id=w.id;
   IF NOT FOUND OR p.metodo<>'wallet' OR p.wallet_reservation_id<>w.riserva_id OR p.importo_autorizzato_cents<>w.importo_cents OR p.stato<>(CASE WHEN w.stato='riservata' THEN 'autorizzato' ELSE 'annullato' END) THEN RAISE EXCEPTION 'WALLET_EXTENDED_AR_PAYMENT_INVALID'; END IF;
   SELECT * INTO g FROM public.ar_gruppi WHERE id=w.id;
   IF NOT FOUND OR g.cliente_id<>w.cliente_id OR g.andata_tipo<>w.tipo OR g.ritorno_tipo<>w.tipo OR g.stato<>(CASE WHEN w.stato='riservata' THEN 'autorizzato' ELSE 'annullato' END) THEN RAISE EXCEPTION 'WALLET_EXTENDED_AR_GROUP_INVALID'; END IF;
 END IF;
END $$;
CREATE FUNCTION public.wallet_extended_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'WALLET_EXTENDED_HISTORY_PROTECTED'; END IF;
 IF ROW(NEW.id,NEW.cliente_id,NEW.idempotency_key,NEW.request_hash,NEW.tipo,NEW.ar,NEW.ar_group_id,NEW.riserva_id,NEW.importo_cents,NEW.tratte,NEW.expires_at,NEW.created_at) IS DISTINCT FROM ROW(OLD.id,OLD.cliente_id,OLD.idempotency_key,OLD.request_hash,OLD.tipo,OLD.ar,OLD.ar_group_id,OLD.riserva_id,OLD.importo_cents,OLD.tratte,OLD.expires_at,OLD.created_at) THEN RAISE EXCEPTION 'WALLET_EXTENDED_IDENTITY_IMMUTABLE'; END IF;
 IF OLD.stato<>'riservata' OR NEW.stato<>'rilasciata' THEN RAISE EXCEPTION 'WALLET_EXTENDED_INVALID_TRANSITION'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wallet_extended_protect BEFORE UPDATE OR DELETE ON public.wallet_checkout_extended FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_protect();
CREATE TRIGGER wallet_extended_truncate BEFORE TRUNCATE ON public.wallet_checkout_extended FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_extended_protect();
CREATE FUNCTION public.wallet_extended_deferred() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM public.wallet_extended_assert(NEW.id); RETURN NULL; END $$;
CREATE CONSTRAINT TRIGGER wallet_extended_session_guard AFTER INSERT OR UPDATE ON public.wallet_checkout_extended DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_deferred();
CREATE FUNCTION public.wallet_extended_reservation_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w uuid;
BEGIN
 SELECT id INTO w FROM public.wallet_checkout_extended WHERE riserva_id=NEW.id;
 IF NOT FOUND THEN
   IF NEW.servizio='shared_single' THEN RAISE EXCEPTION 'WALLET_EXTENDED_ORPHAN_RESERVATION'; END IF;
   RETURN NULL;
 END IF;
 PERFORM public.wallet_extended_assert(w);
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER wallet_extended_reservation_guard AFTER INSERT OR UPDATE ON public.wallet_riserve DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_reservation_deferred();
CREATE FUNCTION public.wallet_extended_ar_group_deferred() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS(SELECT 1 FROM public.wallet_checkout_extended WHERE ar_group_id=NEW.id) THEN PERFORM public.wallet_extended_assert(NEW.id); END IF; RETURN NULL; END $$;
CREATE CONSTRAINT TRIGGER wallet_extended_ar_group_guard AFTER INSERT OR UPDATE ON public.ar_gruppi DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_ar_group_deferred();
CREATE TABLE public.wallet_extended_abort (
 cliente_id integer NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
 idempotency_key uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(cliente_id,idempotency_key)
);
CREATE FUNCTION public.wallet_extended_abort_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'WALLET_EXTENDED_ABORT_HISTORY_PROTECTED'; END $$;
CREATE TRIGGER wallet_extended_abort_protect BEFORE UPDATE OR DELETE ON public.wallet_extended_abort FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_abort_history();
CREATE TRIGGER wallet_extended_abort_truncate BEFORE TRUNCATE ON public.wallet_extended_abort FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_extended_abort_history();
COMMIT;
