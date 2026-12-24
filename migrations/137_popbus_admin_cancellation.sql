-- Development: administrative cancellation of pre-departure single PopBus rides.
-- Never apply automatically to production.
BEGIN;
CREATE TABLE public.popbus_admin_cancellations (
 corsa_id integer PRIMARY KEY REFERENCES public.corse(id) ON DELETE RESTRICT,
 admin_id integer NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
 motivo text NOT NULL CHECK(length(btrim(motivo)) BETWEEN 5 AND 500),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.popbus_admin_cancel_payments (
 pagamento_id integer PRIMARY KEY REFERENCES public.pagamenti(id) ON DELETE RESTRICT,
 corsa_id integer NOT NULL REFERENCES public.popbus_admin_cancellations(corsa_id) ON DELETE RESTRICT,
 prenotazione_id integer NOT NULL UNIQUE REFERENCES public.prenotazioni(id) ON DELETE RESTRICT,
 richiesta_id integer NOT NULL UNIQUE REFERENCES public.richieste_pop_bus(id) ON DELETE RESTRICT,
 cliente_id integer NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
 request_token uuid NOT NULL,
 metodo text NOT NULL CHECK(metodo IN ('wallet','stripe')),
 stripe_ref text UNIQUE,
 autorizzato_cents bigint NOT NULL CHECK(autorizzato_cents>0),
 stato text NOT NULL DEFAULT 'pending' CHECK(stato IN ('pending','released')),
 verified_at timestamptz,
 CHECK((metodo='wallet' AND stripe_ref IS NULL) OR (metodo='stripe' AND stripe_ref ~ '^pi_[A-Za-z0-9_]+$')),
 CHECK((stato='released')=(verified_at IS NOT NULL))
);
CREATE INDEX popbus_admin_cancel_pending ON public.popbus_admin_cancel_payments(corsa_id,pagamento_id) WHERE stato='pending';
CREATE FUNCTION public.popbus_admin_cancel_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM id FROM public.utente WHERE id=NEW.admin_id AND tipo='admin' AND eliminato_il IS NULL FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_CANCEL_ADMIN_REQUIRED'; END IF;
 PERFORM id FROM public.corse WHERE id=NEW.corsa_id AND tipo_corsa='riempimento'
   AND stato IN ('prenotabile','accettata') AND evento_id IS NULL AND start_datetime>clock_timestamp() FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_CANCEL_RIDE_NOT_ELIGIBLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER popbus_admin_cancel_insert BEFORE INSERT ON public.popbus_admin_cancellations FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_insert_guard();
CREATE TRIGGER popbus_admin_cancel_immutable BEFORE UPDATE OR DELETE ON public.popbus_admin_cancellations FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_forbid_mutation();
CREATE TRIGGER popbus_admin_cancel_no_truncate BEFORE TRUNCATE ON public.popbus_admin_cancellations FOR EACH STATEMENT EXECUTE FUNCTION public.popbus_hold_forbid_mutation();
CREATE FUNCTION public.popbus_admin_cancel_job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'POPBUS_CANCEL_JOB_IMMUTABLE'; END IF;
 IF TG_OP='INSERT' AND (NEW.stato<>'pending' OR NEW.verified_at IS NOT NULL) THEN RAISE EXCEPTION 'POPBUS_CANCEL_JOB_INITIAL'; END IF;
 IF TG_OP='UPDATE' AND (
   ROW(NEW.pagamento_id,NEW.corsa_id,NEW.prenotazione_id,NEW.richiesta_id,NEW.cliente_id,NEW.request_token,NEW.metodo,NEW.stripe_ref,NEW.autorizzato_cents)
   IS DISTINCT FROM ROW(OLD.pagamento_id,OLD.corsa_id,OLD.prenotazione_id,OLD.richiesta_id,OLD.cliente_id,OLD.request_token,OLD.metodo,OLD.stripe_ref,OLD.autorizzato_cents)
   OR OLD.stato<>'pending' OR NEW.stato<>'released') THEN RAISE EXCEPTION 'POPBUS_CANCEL_JOB_IMMUTABLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER popbus_admin_cancel_job_identity BEFORE INSERT OR UPDATE OR DELETE ON public.popbus_admin_cancel_payments FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_job_guard();
CREATE TRIGGER popbus_admin_cancel_job_no_truncate BEFORE TRUNCATE ON public.popbus_admin_cancel_payments FOR EACH STATEMENT EXECUTE FUNCTION public.popbus_hold_forbid_mutation();
CREATE FUNCTION public.popbus_admin_cancel_assert(p_ride integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE j record;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.popbus_admin_cancellations WHERE corsa_id=p_ride) THEN RETURN; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.corse WHERE id=p_ride AND stato='annullata' AND tipo_corsa='riempimento')
   OR NOT EXISTS(SELECT 1 FROM public.popbus_admin_cancel_payments WHERE corsa_id=p_ride)
   OR EXISTS(SELECT 1 FROM public.prenotazioni b WHERE b.corsa_id=p_ride AND NOT EXISTS(SELECT 1 FROM public.popbus_admin_cancel_payments jj WHERE jj.prenotazione_id=b.id AND jj.corsa_id=p_ride))
   OR EXISTS(SELECT 1 FROM public.pagamenti p WHERE (p.corsa_id=p_ride OR p.prenotazione_id IN (SELECT id FROM public.prenotazioni WHERE corsa_id=p_ride)) AND NOT EXISTS(SELECT 1 FROM public.popbus_admin_cancel_payments jj WHERE jj.pagamento_id=p.id AND jj.corsa_id=p_ride))
   OR EXISTS(SELECT 1 FROM public.richieste_pop_bus r WHERE r.corsa_id=p_ride AND NOT EXISTS(SELECT 1 FROM public.popbus_admin_cancel_payments jj WHERE jj.richiesta_id=r.id AND jj.corsa_id=p_ride)) THEN
   RAISE EXCEPTION 'POPBUS_CANCEL_SCOPE_INCOMPLETE'; END IF;
 FOR j IN SELECT * FROM public.popbus_admin_cancel_payments WHERE corsa_id=p_ride LOOP
   IF NOT EXISTS(SELECT 1 FROM public.pagamenti p JOIN public.prenotazioni b ON b.id=p.prenotazione_id
    JOIN public.richieste_pop_bus r ON r.id=j.richiesta_id
    WHERE p.id=j.pagamento_id AND p.corsa_id=p_ride AND b.id=j.prenotazione_id AND b.corsa_id=p_ride
    AND b.cliente_id=j.cliente_id AND r.cliente_id=j.cliente_id AND r.corsa_id=p_ride
    AND r.stato='convertita' AND r.request_id=j.request_token AND NOT r.ar_vincolata AND r.ar_group_id IS NULL
    AND r.evento_id IS NULL AND b.ar_group_id IS NULL AND b.ar_tratta IS NULL
    AND p.tipo_corsa='riempimento' AND p.currency='eur' AND p.importo=b.prezzo_totale
    AND p.importo>0 AND p.importo*100<=j.autorizzato_cents
    AND p.stato=CASE WHEN j.stato='released' THEN 'annullato' ELSE 'autorizzazione' END
    AND ((j.metodo='wallet' AND p.popbus_wallet_request_id=r.id AND p.stripe_payment_intent IS NULL
      AND EXISTS(SELECT 1 FROM public.popbus_wallet_hold h JOIN public.wallet_riserve w ON w.id=h.reservation_id
         WHERE h.richiesta_id=r.id AND h.importo_cents=j.autorizzato_cents AND w.stato='rilasciata') AND j.stato='released')
      OR (j.metodo='stripe' AND p.popbus_wallet_request_id IS NULL AND p.stripe_payment_intent=j.stripe_ref
         AND r.payment_intent_id=j.stripe_ref AND COALESCE(r.prezzo_massimo_autorizzato,r.prezzo)*100=j.autorizzato_cents))) THEN
      RAISE EXCEPTION 'POPBUS_CANCEL_PAYMENT_BINDING'; END IF;
 END LOOP;
END $$;
CREATE FUNCTION public.popbus_admin_cancel_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM public.popbus_admin_cancel_assert(NEW.corsa_id); RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_admin_cancel_coverage AFTER INSERT ON public.popbus_admin_cancellations
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_deferred();
CREATE CONSTRAINT TRIGGER popbus_admin_cancel_job_coverage AFTER INSERT OR UPDATE ON public.popbus_admin_cancel_payments
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_deferred();
CREATE FUNCTION public.popbus_admin_cancel_ride_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM public.popbus_admin_cancellations WHERE corsa_id=OLD.id)
   AND NEW.stato IS DISTINCT FROM 'annullata' THEN RAISE EXCEPTION 'POPBUS_CANCEL_RIDE_TERMINAL'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER popbus_admin_cancel_ride_terminal BEFORE UPDATE ON public.corse FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_ride_guard();
CREATE FUNCTION public.popbus_admin_cancel_child_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev integer; next_r integer; direct_prev integer; direct_next integer;
BEGIN
 IF TG_OP<>'INSERT' THEN prev=OLD.corsa_id; END IF;
 IF TG_OP<>'DELETE' THEN next_r=NEW.corsa_id; END IF;
 direct_prev=prev; direct_next=next_r;
 IF TG_TABLE_NAME='pagamenti' THEN
   IF TG_OP<>'INSERT' AND OLD.prenotazione_id IS NOT NULL THEN SELECT corsa_id INTO prev FROM public.prenotazioni WHERE id=OLD.prenotazione_id; END IF;
   IF TG_OP<>'DELETE' AND NEW.prenotazione_id IS NOT NULL THEN SELECT corsa_id INTO next_r FROM public.prenotazioni WHERE id=NEW.prenotazione_id; END IF;
 END IF;
 -- Serialize attaching children against administrative cancellation's ride lock.
 IF next_r IS NOT NULL AND (TG_OP='INSERT' OR next_r IS DISTINCT FROM prev) THEN
   PERFORM id FROM public.corse WHERE id=next_r AND tipo_corsa='riempimento' FOR UPDATE NOWAIT;
 END IF;
 IF EXISTS(SELECT 1 FROM public.popbus_admin_cancellations WHERE corsa_id IN (prev,next_r,direct_prev,direct_next)) THEN
   IF TG_TABLE_NAME='pagamenti' AND TG_OP='UPDATE' THEN
     IF OLD.stato='autorizzazione' AND NEW.stato='annullato'
       AND (to_jsonb(OLD)-'stato'-'updated_at')=(to_jsonb(NEW)-'stato'-'updated_at')
       AND EXISTS(SELECT 1 FROM public.popbus_admin_cancel_payments WHERE pagamento_id=OLD.id AND corsa_id=prev AND stato='pending') THEN RETURN NEW; END IF;
   END IF;
   RAISE EXCEPTION 'POPBUS_CANCEL_CHILD_IMMUTABLE';
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER popbus_admin_cancel_booking_guard BEFORE INSERT OR UPDATE OR DELETE ON public.prenotazioni FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_child_guard();
CREATE TRIGGER popbus_admin_cancel_payment_guard BEFORE INSERT OR UPDATE OR DELETE ON public.pagamenti FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_child_guard();
CREATE TRIGGER popbus_admin_cancel_request_guard BEFORE INSERT OR UPDATE OR DELETE ON public.richieste_pop_bus FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_child_guard();
CREATE CONSTRAINT TRIGGER popbus_admin_cancel_payment_check AFTER UPDATE ON public.pagamenti DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW EXECUTE FUNCTION public.popbus_admin_cancel_deferred();
CREATE OR REPLACE FUNCTION public.popbus_hold_assert(p_request bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  req public.richieste_pop_bus%ROWTYPE;
  b public.popbus_wallet_hold%ROWTYPE;
  res public.wallet_riserve%ROWTYPE;
  pay public.pagamenti%ROWTYPE;
  book public.prenotazioni%ROWTYPE;
  ride public.corse%ROWTYPE;
BEGIN
  SELECT * INTO b FROM public.popbus_wallet_hold WHERE richiesta_id=p_request;
  SELECT * INTO req FROM public.richieste_pop_bus WHERE id=p_request;
  IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_HOLD_REQUEST_NOT_FOUND'; END IF;
  IF req.payment_intent_id IS NULL OR req.payment_intent_id NOT LIKE 'popbus_hold:%' THEN
    IF b.richiesta_id IS NOT NULL THEN RAISE EXCEPTION 'POPBUS_HOLD_REQUEST_REFERENCE_CHANGED'; END IF;
    RETURN;
  END IF;
  IF b.richiesta_id IS NULL OR req.cliente_id IS DISTINCT FROM b.cliente_id
    OR req.request_id::text IS DISTINCT FROM b.request_token::text
    OR req.payment_intent_id IS DISTINCT FROM 'popbus_hold:'||b.request_token::text
    OR req.prezzo IS NULL OR req.prezzo<=0 OR req.prezzo*100>b.importo_cents
    OR b.importo_cents IS DISTINCT FROM req.prezzo_massimo_autorizzato*100
    OR req.conferma_entro IS NULL OR req.ar_vincolata IS TRUE OR req.ar_group_id IS NOT NULL
    OR req.evento_id IS NOT NULL OR req.territorio_snapshot->>'livello' IS DISTINCT FROM 'L2' THEN
    RAISE EXCEPTION 'POPBUS_HOLD_REQUEST_BINDING_MISMATCH';
  END IF;
  SELECT * INTO res FROM public.wallet_riserve WHERE id=b.reservation_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_HOLD_RESERVATION_NOT_FOUND'; END IF;
  SELECT * INTO pay FROM public.pagamenti WHERE popbus_wallet_request_id=p_request;
  IF req.stato IN ('in_attesa','in_lavorazione') THEN
    IF res.stato <> 'riservata' OR req.corsa_id IS NOT NULL OR pay.id IS NOT NULL
      OR req.stato_territoriale IS NULL OR req.stato_territoriale NOT IN ('validato','parziale','provvisorio') THEN
      RAISE EXCEPTION 'POPBUS_HOLD_ACTIVE_REQUIRED';
    END IF;
    IF (req.stato='in_lavorazione' OR req.stato_territoriale='validato') AND NOT COALESCE(public.popbus_punti_operativi(req),false) THEN
      RAISE EXCEPTION 'POPBUS_HOLD_TERRITORIAL_NOT_VALID';
    END IF;
  ELSIF req.stato IN ('annullata','scaduta') THEN
    IF res.stato <> 'rilasciata' OR req.corsa_id IS NOT NULL OR pay.id IS NOT NULL THEN
      RAISE EXCEPTION 'POPBUS_HOLD_RELEASE_REQUIRED';
    END IF;
  ELSIF req.stato='convertita' THEN
    IF req.corsa_id IS NULL OR pay.id IS NULL
      OR pay.corsa_id IS DISTINCT FROM req.corsa_id OR pay.stripe_payment_intent IS NOT NULL
      OR pay.tipo_corsa IS DISTINCT FROM 'riempimento' OR pay.currency IS DISTINCT FROM 'eur'
      OR pay.importo IS NULL OR pay.importo<req.prezzo OR pay.importo*100>b.importo_cents THEN
      RAISE EXCEPTION 'POPBUS_HOLD_SETTLEMENT_BINDING_MISMATCH';
    END IF;
    SELECT * INTO book FROM public.prenotazioni WHERE id=pay.prenotazione_id;
    IF NOT FOUND OR book.cliente_id IS DISTINCT FROM req.cliente_id OR book.corsa_id IS DISTINCT FROM req.corsa_id
      OR book.prezzo_totale IS DISTINCT FROM pay.importo OR book.ar_group_id IS NOT NULL
      OR book.ar_tratta IS NOT NULL THEN
      RAISE EXCEPTION 'POPBUS_HOLD_BOOKING_BINDING_MISMATCH';
    END IF;
    SELECT * INTO ride FROM public.corse WHERE id=req.corsa_id;
    IF NOT FOUND OR ride.tipo_corsa IS DISTINCT FROM 'riempimento' THEN RAISE EXCEPTION 'POPBUS_HOLD_RIDE_BINDING_MISMATCH'; END IF;
    IF ride.stato IS DISTINCT FROM 'annullata' AND NOT COALESCE(public.popbus_punti_operativi(req),false) THEN RAISE EXCEPTION 'POPBUS_HOLD_TERRITORIAL_NOT_VALID'; END IF;
    IF ride.stato='annullata' THEN
      IF pay.stato IS DISTINCT FROM 'annullato' OR res.stato IS DISTINCT FROM 'rilasciata' OR NOT EXISTS(SELECT 1 FROM public.popbus_admin_cancel_payments j WHERE j.corsa_id=ride.id AND j.pagamento_id=pay.id AND j.richiesta_id=req.id AND j.metodo='wallet' AND j.stato='released') THEN RAISE EXCEPTION 'POPBUS_CANCEL_WALLET_RELEASE_REQUIRED'; END IF;
    ELSIF ride.stato='completata' THEN
      IF pay.stato IS DISTINCT FROM 'pagato' OR res.stato IS DISTINCT FROM 'catturata'
        OR res.catturato_cents IS DISTINCT FROM pay.importo*100
        OR pay.commissione IS NULL OR pay.guadagno_autista IS NULL
        OR round(pay.commissione*100) IS DISTINCT FROM round(pay.importo*100*0.15)
        OR round(pay.guadagno_autista*100) IS DISTINCT FROM pay.importo*100-round(pay.importo*100*0.15) THEN
        RAISE EXCEPTION 'POPBUS_HOLD_FINAL_CAPTURE_REQUIRED';
      END IF;
    ELSIF pay.stato IS DISTINCT FROM 'autorizzazione' OR res.stato IS DISTINCT FROM 'riservata' THEN
      RAISE EXCEPTION 'POPBUS_HOLD_CAPTURE_NOT_DUE';
    END IF;
  ELSE
    RAISE EXCEPTION 'POPBUS_HOLD_INVALID_REQUEST_STATE';
  END IF;
END $$;


COMMIT;
