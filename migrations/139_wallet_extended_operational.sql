-- Extended Wallet operational bridge. Install after 138, never enable from a LIVE environment.
BEGIN;
ALTER TABLE public.wallet_checkout_extended ADD COLUMN operativa boolean NOT NULL DEFAULT false;
ALTER TABLE public.wallet_checkout_extended DROP CONSTRAINT wallet_checkout_extended_stato_check;
ALTER TABLE public.wallet_checkout_extended ADD CHECK(stato IN ('riservata','rilasciata','catturata'));
-- Replace the previous two-state closed_at constraint.
DO $$
DECLARE n text;
BEGIN
 SELECT conname INTO n FROM pg_constraint WHERE conrelid='public.wallet_checkout_extended'::regclass
 AND contype='c' AND pg_get_constraintdef(oid) LIKE '%closed_at%';
 IF n IS NULL THEN RAISE EXCEPTION 'WALLET_EXTENDED_CLOSE_CONSTRAINT_MISSING'; END IF;
 EXECUTE format('ALTER TABLE public.wallet_checkout_extended DROP CONSTRAINT %I',n);
END $$;
ALTER TABLE public.wallet_checkout_extended ADD CHECK((stato='riservata')=(closed_at IS NULL));
CREATE TABLE public.wallet_extended_legs (
 checkout_id uuid NOT NULL REFERENCES public.wallet_checkout_extended(id) ON DELETE RESTRICT,
 ar_tratta text NOT NULL CHECK(ar_tratta IN ('andata','ritorno')),
 request_token uuid NOT NULL UNIQUE,
 pending_id bigint UNIQUE REFERENCES public.pending(id) ON DELETE RESTRICT,
 popbus_id bigint UNIQUE REFERENCES public.richieste_pop_bus(id) ON DELETE RESTRICT,
 booking_id bigint UNIQUE REFERENCES public.prenotazioni(id) ON DELETE RESTRICT,
 operator_id bigint REFERENCES public.utente(id) ON DELETE RESTRICT,
 accepted_at timestamptz,
 scelta_conducente jsonb,
 catturato_cents bigint,
 commissione_cents bigint,
 autista_cents bigint,
 PRIMARY KEY(checkout_id,ar_tratta),
 CHECK((pending_id IS NULL)<>(popbus_id IS NULL)),
 CHECK((operator_id IS NULL)=(accepted_at IS NULL)),
 CHECK((catturato_cents IS NULL AND commissione_cents IS NULL AND autista_cents IS NULL)
 OR (booking_id IS NOT NULL AND catturato_cents>0 AND commissione_cents>=0 AND autista_cents>=0 AND catturato_cents=commissione_cents+autista_cents))
);
CREATE TABLE public.wallet_extended_admin_cancellations (
 checkout_id uuid PRIMARY KEY REFERENCES public.wallet_checkout_extended(id) ON DELETE RESTRICT,
 admin_id integer NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
 motivo text NOT NULL CHECK(length(btrim(motivo)) BETWEEN 5 AND 500),
 modo text NOT NULL CHECK(modo IN ('integrale','parziale')),
 tratte_annullate text[] NOT NULL CHECK(cardinality(tratte_annullate) BETWEEN 1 AND 2 AND tratte_annullate <@ ARRAY['andata','ritorno']::text[] AND array_position(tratte_annullate,NULL) IS NULL),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION public.wallet_extended_admin_cancel_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'WALLET_EXTENDED_CANCEL_HISTORY_PROTECTED'; END IF;
 PERFORM 1 FROM public.utente WHERE id=NEW.admin_id AND tipo='admin' AND eliminato_il IS NULL FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'WALLET_EXTENDED_ADMIN_REQUIRED'; END IF;
 PERFORM 1 FROM public.wallet_checkout_extended w WHERE w.id=NEW.checkout_id AND w.operativa AND w.stato='riservata' FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'WALLET_EXTENDED_CANCEL_NOT_ELIGIBLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wallet_extended_admin_cancel_protect BEFORE INSERT OR UPDATE OR DELETE ON public.wallet_extended_admin_cancellations FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_admin_cancel_protect();
CREATE TRIGGER wallet_extended_admin_cancel_truncate BEFORE TRUNCATE ON public.wallet_extended_admin_cancellations FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_extended_admin_cancel_protect();
CREATE INDEX wallet_extended_legs_booking_idx ON public.wallet_extended_legs(booking_id);
CREATE FUNCTION public.wallet_extended_leg_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'WALLET_EXTENDED_LEG_HISTORY_PROTECTED'; END IF;
 IF ROW(NEW.checkout_id,NEW.ar_tratta,NEW.request_token,NEW.pending_id,NEW.popbus_id)
 IS DISTINCT FROM ROW(OLD.checkout_id,OLD.ar_tratta,OLD.request_token,OLD.pending_id,OLD.popbus_id)
 OR (OLD.booking_id IS NOT NULL AND NEW.booking_id IS DISTINCT FROM OLD.booking_id)
 OR (OLD.operator_id IS NOT NULL AND ROW(NEW.operator_id,NEW.accepted_at,NEW.scelta_conducente) IS DISTINCT FROM ROW(OLD.operator_id,OLD.accepted_at,OLD.scelta_conducente))
 OR (OLD.catturato_cents IS NOT NULL AND ROW(NEW.catturato_cents,NEW.commissione_cents,NEW.autista_cents) IS DISTINCT FROM ROW(OLD.catturato_cents,OLD.commissione_cents,OLD.autista_cents))
 THEN RAISE EXCEPTION 'WALLET_EXTENDED_LEG_IMMUTABLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wallet_extended_leg_protect BEFORE UPDATE OR DELETE ON public.wallet_extended_legs FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_leg_protect();
CREATE TRIGGER wallet_extended_leg_truncate BEFORE TRUNCATE ON public.wallet_extended_legs FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_extended_leg_protect();
CREATE OR REPLACE FUNCTION public.wallet_extended_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'WALLET_EXTENDED_HISTORY_PROTECTED'; END IF;
 IF ROW(NEW.id,NEW.cliente_id,NEW.idempotency_key,NEW.request_hash,NEW.tipo,NEW.ar,NEW.ar_group_id,NEW.riserva_id,NEW.importo_cents,NEW.tratte,NEW.expires_at,NEW.created_at,NEW.operativa) IS DISTINCT FROM ROW(OLD.id,OLD.cliente_id,OLD.idempotency_key,OLD.request_hash,OLD.tipo,OLD.ar,OLD.ar_group_id,OLD.riserva_id,OLD.importo_cents,OLD.tratte,OLD.expires_at,OLD.created_at,OLD.operativa) THEN RAISE EXCEPTION 'WALLET_EXTENDED_IDENTITY_IMMUTABLE'; END IF;
 IF OLD.stato<>'riservata' OR NEW.stato NOT IN ('rilasciata','catturata') THEN RAISE EXCEPTION 'WALLET_EXTENDED_INVALID_TRANSITION'; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION public.wallet_extended_assert(sid uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE w public.wallet_checkout_extended%ROWTYPE; r public.wallet_riserve%ROWTYPE; p public.ar_pagamenti%ROWTYPE; g public.ar_gruppi%ROWTYPE;
 n integer; bound integer; total bigint; l record; q jsonb; b record; req record; admin_cancel boolean; admin_mode text; canceled_legs text[]; canceled_leg boolean;
BEGIN
 SELECT * INTO w FROM public.wallet_checkout_extended WHERE id=sid;
 IF NOT FOUND THEN RAISE EXCEPTION 'WALLET_EXTENDED_SESSION_MISSING'; END IF;
 SELECT * INTO r FROM public.wallet_riserve WHERE id=w.riserva_id;
 IF NOT FOUND OR r.utente_id<>w.cliente_id OR r.importo_cents<>w.importo_cents OR r.stato<>w.stato THEN
   RAISE EXCEPTION 'WALLET_EXTENDED_RESERVATION_INVALID';
 END IF;
 SELECT count(*),count(booking_id),coalesce(sum(catturato_cents),0) INTO n,bound,total FROM public.wallet_extended_legs WHERE checkout_id=sid;
 SELECT modo,tratte_annullate INTO admin_mode,canceled_legs FROM public.wallet_extended_admin_cancellations WHERE checkout_id=sid;
 admin_cancel=FOUND;
 IF admin_cancel AND (NOT w.operativa OR bound<>n OR n=0 OR
   (admin_mode='integrale' AND (w.stato<>'rilasciata' OR cardinality(canceled_legs)<>n)) OR
    (admin_mode='parziale' AND (NOT w.ar OR n<>2 OR w.stato<>'catturata' OR canceled_legs IS DISTINCT FROM ARRAY['ritorno']::text[]))) THEN
   RAISE EXCEPTION 'WALLET_EXTENDED_ADMIN_CANCEL_INCOMPLETE'; END IF;
 IF NOT w.operativa THEN
   IF n<>0 OR r.catturato_cents<>0 OR w.stato='catturata' THEN RAISE EXCEPTION 'WALLET_EXTENDED_STAGE_ONLY'; END IF;
 ELSE
   IF n<>jsonb_array_length(w.tratte) OR bound NOT IN (0,n) OR (w.stato='rilasciata' AND bound<>0 AND NOT admin_cancel) THEN RAISE EXCEPTION 'WALLET_EXTENDED_LEGS_INCOMPLETE'; END IF;
   FOR l IN SELECT * FROM public.wallet_extended_legs WHERE checkout_id=sid LOOP
     canceled_leg=admin_cancel AND l.ar_tratta=ANY(canceled_legs);
     SELECT x INTO q FROM jsonb_array_elements(w.tratte) x WHERE x->>'ar_tratta'=l.ar_tratta;
     IF NOT FOUND THEN RAISE EXCEPTION 'WALLET_EXTENDED_QUOTE_LEG_MISSING'; END IF;
     IF l.pending_id IS NOT NULL THEN
       SELECT cliente_id,request_id,payment_intent_id,ar_group_id,ar_tratta,ar_vincolata,stato,corsa_id,prezzo,posti_richiesti,tipo_corsa,veicolo_id,tratta_id,start_offset,end_offset,start_index_polyline,end_index_polyline,start_datetime INTO req FROM public.pending WHERE id=l.pending_id;
       IF w.tipo='popbus' OR req.tipo_corsa<>w.tipo OR req.veicolo_id IS DISTINCT FROM (q->>'veicoloId')::bigint OR req.tratta_id IS DISTINCT FROM (q->>'trattaId')::bigint OR req.start_offset IS DISTINCT FROM (q->>'startOffset')::numeric OR req.end_offset IS DISTINCT FROM (q->>'endOffset')::numeric OR req.start_index_polyline IS DISTINCT FROM (q->>'startIndex')::integer OR req.end_index_polyline IS DISTINCT FROM (q->>'endIndex')::integer OR ((l.booking_id IS NULL OR q->>'corsaId' IS NOT NULL) AND req.corsa_id IS DISTINCT FROM (q->>'corsaId')::bigint) THEN RAISE EXCEPTION 'WALLET_EXTENDED_PENDING_IDENTITY'; END IF;
     ELSE
       SELECT cliente_id,request_id,payment_intent_id,ar_group_id,ar_tratta,ar_vincolata,stato,corsa_id,prezzo,posti_richiesti,prezzo_massimo_autorizzato,start_datetime,stato_territoriale INTO req FROM public.richieste_pop_bus WHERE id=l.popbus_id;
       IF w.tipo<>'popbus' OR req.prezzo_massimo_autorizzato*100 IS DISTINCT FROM (q->>'massimo_cents')::numeric THEN RAISE EXCEPTION 'WALLET_EXTENDED_POPBUS_IDENTITY'; END IF;
     END IF;
     IF req.cliente_id IS DISTINCT FROM w.cliente_id::bigint OR req.request_id::text IS DISTINCT FROM l.request_token::text
       OR req.payment_intent_id IS DISTINCT FROM 'wext:'||l.request_token::text
       OR req.ar_group_id IS DISTINCT FROM w.ar_group_id OR req.ar_tratta IS DISTINCT FROM (CASE WHEN w.ar THEN l.ar_tratta ELSE NULL END)
       OR coalesce(req.ar_vincolata,false) IS DISTINCT FROM w.ar OR req.prezzo*100 IS DISTINCT FROM (q->>'prezzo_cents')::numeric
       OR req.posti_richiesti IS DISTINCT FROM (q->>'count')::integer OR req.start_datetime IS DISTINCT FROM (q->>'when')::timestamptz THEN RAISE EXCEPTION 'WALLET_EXTENDED_REQUEST_BINDING'; END IF;
     IF l.booking_id IS NULL AND w.stato='riservata' AND NOT (CASE WHEN w.tipo='popbus' THEN req.stato IN ('in_attesa','in_lavorazione') ELSE req.stato='pending' END) THEN RAISE EXCEPTION 'WALLET_EXTENDED_ACTIVE_REQUEST_INVALID'; END IF;
     IF l.booking_id IS NOT NULL THEN
       IF l.operator_id IS NULL THEN RAISE EXCEPTION 'WALLET_EXTENDED_OPERATOR_MISSING'; END IF;
       IF w.tipo='popbus' AND NOT EXISTS(SELECT 1 FROM public.richieste_pop_bus rr WHERE rr.id=l.popbus_id AND rr.stato_territoriale='validato') THEN RAISE EXCEPTION 'WALLET_EXTENDED_POPBUS_TERRITORY_INVALID'; END IF;
       SELECT pr.cliente_id,pr.ar_group_id,pr.ar_tratta,pr.corsa_id,pr.prezzo_totale,pr.posti_richiesti,c.stato,c.tipo_corsa,c.veicolo_id INTO b
       FROM public.prenotazioni pr JOIN public.corse c ON c.id=pr.corsa_id WHERE pr.id=l.booking_id;
       IF NOT FOUND OR b.cliente_id IS DISTINCT FROM w.cliente_id::bigint OR b.ar_group_id IS DISTINCT FROM w.ar_group_id
         OR b.ar_tratta IS DISTINCT FROM (CASE WHEN w.ar THEN l.ar_tratta ELSE NULL END)
         OR b.corsa_id IS DISTINCT FROM req.corsa_id OR b.posti_richiesti IS DISTINCT FROM req.posti_richiesti
         OR b.tipo_corsa IS DISTINCT FROM (CASE WHEN w.tipo='popbus' THEN 'riempimento' ELSE w.tipo END)
         OR b.prezzo_totale IS NULL OR b.prezzo_totale<=0 OR b.prezzo_totale*100>(q->>'massimo_cents')::numeric
         OR (w.tipo='privata' AND b.prezzo_totale*100<>(q->>'prezzo_cents')::numeric)
         OR (w.tipo='popbus' AND b.prezzo_totale*100<(q->>'prezzo_cents')::numeric)
         OR req.stato IS DISTINCT FROM (CASE WHEN w.tipo='popbus' THEN 'convertita' ELSE 'accettata' END)
         OR EXISTS(SELECT 1 FROM public.pagamenti WHERE prenotazione_id=l.booking_id)
         THEN RAISE EXCEPTION 'WALLET_EXTENDED_BOOKING_BINDING'; END IF;
       IF canceled_leg AND (b.stato<>'annullata' OR l.catturato_cents IS NOT NULL OR EXISTS(SELECT 1 FROM public.prenotazioni pp WHERE pp.corsa_id=b.corsa_id AND pp.id<>l.booking_id)) THEN RAISE EXCEPTION 'WALLET_EXTENDED_ADMIN_CANCEL_RIDE_INVALID'; END IF;
       IF admin_cancel AND admin_mode='integrale' AND NOT canceled_leg THEN RAISE EXCEPTION 'WALLET_EXTENDED_ADMIN_CANCEL_SCOPE_INVALID'; END IF;
       IF w.stato='catturata' AND NOT canceled_leg AND (b.stato<>'completata' OR l.catturato_cents IS DISTINCT FROM b.prezzo_totale*100) THEN RAISE EXCEPTION 'WALLET_EXTENDED_CAPTURE_NOT_COMPLETE'; END IF;
     ELSIF w.stato='rilasciata' AND req.stato IS DISTINCT FROM (CASE WHEN w.tipo='popbus' THEN 'annullata' ELSE 'rifiutata' END) THEN
       RAISE EXCEPTION 'WALLET_EXTENDED_RELEASE_NOT_CANCELLED';
     END IF;
   END LOOP;
   IF (w.stato='catturata' AND (bound<>n OR total<>r.catturato_cents OR total<=0)) OR (w.stato<>'catturata' AND (total<>0 OR r.catturato_cents<>0)) THEN RAISE EXCEPTION 'WALLET_EXTENDED_CAPTURE_MISMATCH'; END IF;
 END IF;
 IF w.ar THEN
   SELECT * INTO p FROM public.ar_pagamenti WHERE ar_group_id=w.id;
   IF NOT FOUND OR p.metodo<>'wallet' OR p.wallet_reservation_id<>w.riserva_id OR p.importo_autorizzato_cents<>w.importo_cents OR p.stato<>(CASE w.stato WHEN 'riservata' THEN 'autorizzato' WHEN 'catturata' THEN 'catturato' ELSE 'annullato' END) THEN RAISE EXCEPTION 'WALLET_EXTENDED_AR_PAYMENT_INVALID'; END IF;
   SELECT * INTO g FROM public.ar_gruppi WHERE id=w.id;
   IF NOT FOUND OR g.cliente_id<>w.cliente_id OR g.andata_tipo<>w.tipo OR g.ritorno_tipo<>w.tipo OR
    NOT (CASE WHEN w.stato='rilasciata' THEN g.stato='annullato' WHEN w.operativa AND bound=n THEN g.stato='confermato' WHEN w.operativa THEN g.stato IN ('autorizzato','in_attesa','pronto') ELSE g.stato='autorizzato' END) THEN RAISE EXCEPTION 'WALLET_EXTENDED_AR_GROUP_INVALID'; END IF;
 END IF;
END $$;
CREATE FUNCTION public.wallet_extended_leg_deferred() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM public.wallet_extended_assert(NEW.checkout_id); RETURN NULL; END $$;
CREATE CONSTRAINT TRIGGER wallet_extended_leg_guard AFTER INSERT OR UPDATE ON public.wallet_extended_legs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_leg_deferred();
-- Reject alternative payment records for operationally linked bookings.
CREATE FUNCTION public.wallet_extended_no_legacy_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.prenotazione_id IS NOT NULL AND EXISTS(SELECT 1 FROM public.wallet_extended_legs WHERE booking_id=NEW.prenotazione_id) THEN RAISE EXCEPTION 'WALLET_EXTENDED_LEGACY_PAYMENT_FORBIDDEN'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wallet_extended_no_legacy BEFORE INSERT OR UPDATE ON public.pagamenti FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_no_legacy_payment();
CREATE FUNCTION public.wallet_extended_related_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item record; target bigint;
BEGIN
 target=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
 IF TG_TABLE_NAME IN ('pending','richieste_pop_bus') AND left(to_jsonb(NEW)->>'payment_intent_id',5)='wext:' AND NOT EXISTS(SELECT 1 FROM public.wallet_extended_legs l WHERE (TG_TABLE_NAME='pending' AND l.pending_id=target) OR (TG_TABLE_NAME='richieste_pop_bus' AND l.popbus_id=target)) THEN RAISE EXCEPTION 'WALLET_EXTENDED_ORPHAN_REQUEST'; END IF;
 FOR item IN SELECT DISTINCT l.checkout_id FROM public.wallet_extended_legs l LEFT JOIN public.prenotazioni pr ON pr.id=l.booking_id WHERE
  (TG_TABLE_NAME='pending' AND l.pending_id=target) OR (TG_TABLE_NAME='richieste_pop_bus' AND l.popbus_id=target) OR
  (TG_TABLE_NAME='prenotazioni' AND l.booking_id=target) OR (TG_TABLE_NAME='corse' AND pr.corsa_id=target)
 LOOP PERFORM public.wallet_extended_assert(item.checkout_id); END LOOP;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER wallet_extended_pending_guard AFTER INSERT OR UPDATE ON public.pending DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_related_guard();
CREATE CONSTRAINT TRIGGER wallet_extended_popbus_guard AFTER INSERT OR UPDATE ON public.richieste_pop_bus DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_related_guard();
CREATE CONSTRAINT TRIGGER wallet_extended_booking_guard AFTER UPDATE ON public.prenotazioni DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_related_guard();
CREATE CONSTRAINT TRIGGER wallet_extended_ride_guard AFTER UPDATE ON public.corse DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_related_guard();
CREATE CONSTRAINT TRIGGER wallet_extended_admin_cancel_deferred AFTER INSERT ON public.wallet_extended_admin_cancellations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_leg_deferred();
CREATE VIEW public.wallet_extended_contabilita AS
 SELECT w.id AS checkout_id,l.ar_tratta,l.booking_id,pr.corsa_id,c.veicolo_id,l.operator_id AS operatore_id,w.tipo,w.stato,
        l.catturato_cents AS importo_cents,l.commissione_cents,l.autista_cents,w.closed_at AS contabilizzato_il
 FROM public.wallet_checkout_extended w JOIN public.wallet_extended_legs l ON l.checkout_id=w.id
 JOIN public.prenotazioni pr ON pr.id=l.booking_id JOIN public.corse c ON c.id=pr.corsa_id JOIN public.veicolo v ON v.id=c.veicolo_id
 WHERE w.operativa AND w.stato='catturata' AND l.catturato_cents IS NOT NULL;
COMMIT;
