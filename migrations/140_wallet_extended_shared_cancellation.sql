-- Preserve agreed fares on shared ride cancellation; Turentu funds the operator's missing share only if the mission is completed.
BEGIN;
ALTER TABLE public.corse ADD COLUMN wallet_extended_frozen boolean NOT NULL DEFAULT false;
ALTER TABLE public.prenotazioni ADD COLUMN wallet_extended_annullata boolean NOT NULL DEFAULT false;
CREATE TABLE public.wallet_extended_shared_cancellations (
 booking_id bigint PRIMARY KEY REFERENCES public.prenotazioni(id) ON DELETE RESTRICT,
 checkout_id uuid NOT NULL REFERENCES public.wallet_extended_admin_cancellations(checkout_id) ON DELETE RESTRICT,
 corsa_id bigint NOT NULL REFERENCES public.corse(id) ON DELETE RESTRICT,
 operatore_id bigint NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
 quota_cents bigint NOT NULL CHECK(quota_cents>0),
 commissione_cents bigint NOT NULL CHECK(commissione_cents>=0),
 compensazione_cents bigint NOT NULL CHECK(compensazione_cents>=0 AND quota_cents=commissione_cents+compensazione_cents),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(commissione_cents=round(quota_cents::numeric*0.15))
);
CREATE INDEX wallet_extended_shared_cancel_ride_idx ON public.wallet_extended_shared_cancellations(corsa_id);
CREATE FUNCTION public.wallet_extended_shared_cancel_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b record;
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'WALLET_EXTENDED_SHARED_CANCEL_IMMUTABLE'; END IF;
 SELECT w.tipo,w.stato,w.operativa,w.cliente_id,l.operator_id,l.ar_tratta,p.prezzo_totale,p.corsa_id,c.stato AS corsa_stato,c.wallet_extended_frozen,c.start_datetime,a.tratte_annullate INTO b
 FROM public.wallet_checkout_extended w JOIN public.wallet_extended_legs l ON l.checkout_id=w.id JOIN public.prenotazioni p ON p.id=l.booking_id JOIN public.corse c ON c.id=p.corsa_id JOIN public.wallet_extended_admin_cancellations a ON a.checkout_id=w.id
 WHERE w.id=NEW.checkout_id AND l.booking_id=NEW.booking_id FOR SHARE OF w,l,p,c,a;
 IF NOT FOUND OR b.tipo NOT IN ('condivisa','popbus') OR b.stato<>'riservata' OR NOT b.operativa OR NOT b.wallet_extended_frozen OR b.corsa_stato NOT IN ('prenotabile','accettata') OR b.start_datetime<=clock_timestamp() OR b.operator_id IS DISTINCT FROM NEW.operatore_id OR b.corsa_id<>NEW.corsa_id OR b.prezzo_totale*100<>NEW.quota_cents OR NOT b.ar_tratta=ANY(b.tratte_annullate) THEN RAISE EXCEPTION 'WALLET_EXTENDED_SHARED_CANCEL_INVALID'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.prenotazioni p WHERE p.corsa_id=NEW.corsa_id AND p.id<>NEW.booking_id AND NOT EXISTS(SELECT 1 FROM public.wallet_extended_shared_cancellations s WHERE s.booking_id=p.id)) THEN RAISE EXCEPTION 'WALLET_EXTENDED_SHARED_CANCEL_NO_OTHER_PASSENGERS'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wallet_extended_shared_cancel_identity BEFORE INSERT OR UPDATE OR DELETE ON public.wallet_extended_shared_cancellations FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_shared_cancel_guard();
CREATE TRIGGER wallet_extended_shared_cancel_truncate BEFORE TRUNCATE ON public.wallet_extended_shared_cancellations FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_extended_shared_cancel_guard();
CREATE FUNCTION public.wallet_extended_frozen_booking_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE frozen boolean;
BEGIN
 IF TG_OP='INSERT' THEN IF NEW.wallet_extended_annullata THEN RAISE EXCEPTION 'WALLET_EXTENDED_SHARED_CANCEL_UNBOUND'; END IF; SELECT wallet_extended_frozen INTO frozen FROM public.corse WHERE id=NEW.corsa_id FOR SHARE; IF frozen THEN RAISE EXCEPTION 'WALLET_EXTENDED_RIDE_FARE_FROZEN'; END IF; RETURN NEW; END IF;
 SELECT wallet_extended_frozen INTO frozen FROM public.corse WHERE id=OLD.corsa_id FOR SHARE;
 IF TG_OP='UPDATE' AND NEW.wallet_extended_annullata IS DISTINCT FROM OLD.wallet_extended_annullata THEN
   IF OLD.wallet_extended_annullata OR NOT EXISTS(SELECT 1 FROM public.wallet_extended_shared_cancellations s WHERE s.booking_id=NEW.id) THEN RAISE EXCEPTION 'WALLET_EXTENDED_SHARED_CANCEL_UNBOUND'; END IF;
 END IF;
 IF frozen AND (TG_OP='DELETE' OR NEW.prezzo_totale IS DISTINCT FROM OLD.prezzo_totale OR NEW.corsa_id IS DISTINCT FROM OLD.corsa_id OR NEW.posti_richiesti IS DISTINCT FROM OLD.posti_richiesti) THEN RAISE EXCEPTION 'WALLET_EXTENDED_RIDE_FARE_FROZEN'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER wallet_extended_frozen_booking BEFORE INSERT OR UPDATE OR DELETE ON public.prenotazioni FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_frozen_booking_guard();
CREATE FUNCTION public.wallet_extended_shared_cancel_mark() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE public.prenotazioni SET wallet_extended_annullata=true WHERE id=NEW.booking_id AND NOT wallet_extended_annullata; IF NOT FOUND THEN RAISE EXCEPTION 'WALLET_EXTENDED_SHARED_CANCEL_UNBOUND'; END IF; RETURN NEW; END $$;
CREATE TRIGGER wallet_extended_shared_cancel_mark AFTER INSERT ON public.wallet_extended_shared_cancellations FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_shared_cancel_mark();
CREATE FUNCTION public.wallet_extended_frozen_ride_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.wallet_extended_frozen AND (NOT NEW.wallet_extended_frozen OR NEW.prezzo_fisso IS DISTINCT FROM OLD.prezzo_fisso OR NEW.prenotazione_origine_id IS DISTINCT FROM OLD.prenotazione_origine_id) THEN RAISE EXCEPTION 'WALLET_EXTENDED_RIDE_FARE_FROZEN'; END IF; RETURN NEW; END $$;
CREATE TRIGGER wallet_extended_frozen_ride BEFORE UPDATE ON public.corse FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_frozen_ride_guard();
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
       IF canceled_leg THEN
         IF l.catturato_cents IS NOT NULL THEN RAISE EXCEPTION 'WALLET_EXTENDED_ADMIN_CANCEL_RIDE_INVALID'; END IF;
         IF EXISTS(SELECT 1 FROM public.wallet_extended_shared_cancellations s WHERE s.booking_id=l.booking_id AND s.checkout_id=w.id AND s.corsa_id=b.corsa_id AND s.operatore_id=l.operator_id AND s.quota_cents=b.prezzo_totale*100) THEN
           IF w.tipo NOT IN ('condivisa','popbus') OR NOT EXISTS(SELECT 1 FROM public.corse c WHERE c.id=b.corsa_id AND c.wallet_extended_frozen) THEN RAISE EXCEPTION 'WALLET_EXTENDED_SHARED_CANCEL_INVALID'; END IF;
         ELSIF b.stato<>'annullata' OR EXISTS(SELECT 1 FROM public.prenotazioni pp WHERE pp.corsa_id=b.corsa_id AND pp.id<>l.booking_id AND NOT EXISTS(SELECT 1 FROM public.wallet_extended_shared_cancellations s WHERE s.booking_id=pp.id)) THEN RAISE EXCEPTION 'WALLET_EXTENDED_ADMIN_CANCEL_RIDE_INVALID'; END IF;
       ELSIF EXISTS(SELECT 1 FROM public.wallet_extended_shared_cancellations s WHERE s.booking_id=l.booking_id) THEN RAISE EXCEPTION 'WALLET_EXTENDED_SHARED_CANCEL_UNBOUND'; END IF;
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

CREATE CONSTRAINT TRIGGER wallet_extended_shared_cancel_deferred AFTER INSERT ON public.wallet_extended_shared_cancellations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_leg_deferred();
CREATE VIEW public.wallet_extended_compensazioni AS SELECT s.*, CASE WHEN c.stato='completata' THEN 'dovuta' WHEN c.stato='annullata' THEN 'non_dovuta' ELSE 'in_attesa' END AS stato_compensazione, CASE WHEN c.stato='completata' THEN s.compensazione_cents ELSE 0 END AS dovuto_cents FROM public.wallet_extended_shared_cancellations s JOIN public.corse c ON c.id=s.corsa_id;
COMMIT;
