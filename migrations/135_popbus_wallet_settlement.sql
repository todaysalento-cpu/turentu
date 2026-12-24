-- DEVELOPMENT DRAFT. Conversion and end-of-ride financial binding.
-- Do not apply to a live DB before all runtime integration tests pass.
BEGIN;
ALTER TABLE public.pagamenti ADD COLUMN popbus_wallet_request_id bigint UNIQUE
  REFERENCES public.popbus_wallet_hold(richiesta_id) ON DELETE RESTRICT;
ALTER TABLE public.pagamenti ADD CONSTRAINT popbus_wallet_no_stripe_ref CHECK
  (popbus_wallet_request_id IS NULL OR (stripe_payment_intent IS NULL AND tipo_corsa='riempimento'
    AND prenotazione_id IS NOT NULL AND corsa_id IS NOT NULL AND currency='eur'));

CREATE FUNCTION public.popbus_hold_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.popbus_wallet_request_id IS DISTINCT FROM OLD.popbus_wallet_request_id THEN
    RAISE EXCEPTION 'POPBUS_HOLD_PAYMENT_IDENTITY_IMMUTABLE';
  END IF;
  IF TG_OP='UPDATE' AND OLD.popbus_wallet_request_id IS NOT NULL AND
    ROW(NEW.id,NEW.prenotazione_id,NEW.corsa_id,NEW.importo,NEW.stripe_payment_intent,NEW.tipo_corsa,NEW.currency)
    IS DISTINCT FROM ROW(OLD.id,OLD.prenotazione_id,OLD.corsa_id,OLD.importo,OLD.stripe_payment_intent,OLD.tipo_corsa,OLD.currency) THEN
    RAISE EXCEPTION 'POPBUS_HOLD_PAYMENT_IDENTITY_IMMUTABLE';
  END IF;
  IF TG_OP='UPDATE' AND OLD.popbus_wallet_request_id IS NOT NULL AND OLD.stato='pagato' AND NEW.stato IS DISTINCT FROM OLD.stato THEN
    RAISE EXCEPTION 'POPBUS_HOLD_CAPTURE_IMMUTABLE';
  END IF;
  IF NEW.prenotazione_id IS NOT NULL THEN
    PERFORM id FROM public.prenotazioni WHERE id=NEW.prenotazione_id FOR UPDATE NOWAIT;
    IF EXISTS(SELECT 1 FROM public.pagamenti p WHERE p.prenotazione_id=NEW.prenotazione_id
      AND p.id IS DISTINCT FROM NEW.id AND (p.popbus_wallet_request_id IS NOT NULL OR NEW.popbus_wallet_request_id IS NOT NULL)) THEN
      RAISE EXCEPTION 'POPBUS_HOLD_DUPLICATE_PAYMENT';
    END IF;
  END IF;
  IF NEW.popbus_wallet_request_id IS NOT NULL THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'POPBUS_HOLD_ISOLATION_UNSUPPORTED';
    END IF;
    IF TG_OP='INSERT' AND NEW.stato IS DISTINCT FROM 'autorizzazione' THEN
      RAISE EXCEPTION 'POPBUS_HOLD_PAYMENT_INITIAL_STATE';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER popbus_hold_payment_identity BEFORE INSERT OR UPDATE ON public.pagamenti FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_payment_guard();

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
    IF NOT COALESCE(public.popbus_punti_operativi(req),false) OR req.corsa_id IS NULL OR pay.id IS NULL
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
    IF ride.stato='completata' THEN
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

-- Quote identity cannot drift after reservation: promotion may only resolve matching stop IDs.
CREATE FUNCTION public.popbus_hold_quote_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item text;
BEGIN
  IF OLD.payment_intent_id NOT LIKE 'popbus_hold:%' OR OLD.payment_intent_id IS NULL THEN RETURN NEW; END IF;
  FOREACH item IN ARRAY ARRAY['origine','destinazione','start_datetime','posti_richiesti','classe',
    'origine_nodo_territoriale_id','destinazione_nodo_territoriale_id','evento_id','origine_richiesta',
    'scadenza_conferma_ore','territorio_snapshot','start_node_id','end_node_id']
  LOOP
    IF to_jsonb(NEW)->item IS DISTINCT FROM to_jsonb(OLD)->item THEN RAISE EXCEPTION 'POPBUS_HOLD_QUOTE_IMMUTABLE'; END IF;
  END LOOP;
  IF OLD.stato='convertita' AND ROW(NEW.stato,NEW.corsa_id) IS DISTINCT FROM ROW(OLD.stato,OLD.corsa_id) THEN
    RAISE EXCEPTION 'POPBUS_HOLD_CONVERTED_IMMUTABLE';
  END IF;
  IF OLD.stato_territoriale='validato' AND NEW.stato_territoriale IS DISTINCT FROM OLD.stato_territoriale THEN
    RAISE EXCEPTION 'POPBUS_HOLD_TERRITORIAL_IMMUTABLE';
  END IF;
  FOREACH item IN ARRAY ARRAY['origine_fermata_id','destinazione_fermata_id'] LOOP
    IF to_jsonb(NEW)->item IS DISTINCT FROM to_jsonb(OLD)->item AND
       NOT (OLD.stato_territoriale IN ('parziale','provvisorio') AND OLD.stato='in_attesa' AND OLD.corsa_id IS NULL
            AND (to_jsonb(OLD)->>item) IS NULL AND (to_jsonb(NEW)->>item) IS NOT NULL) THEN
      RAISE EXCEPTION 'POPBUS_HOLD_STOP_IMMUTABLE';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER popbus_hold_quote_identity BEFORE UPDATE ON public.richieste_pop_bus
  FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_quote_guard();

CREATE FUNCTION public.popbus_hold_payment_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.popbus_wallet_request_id IS NOT NULL THEN
    PERFORM public.popbus_hold_assert(NEW.popbus_wallet_request_id);
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_hold_payment_consistency AFTER INSERT OR UPDATE ON public.pagamenti
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_payment_deferred();

CREATE FUNCTION public.popbus_hold_ride_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r bigint;
BEGIN
  FOR r IN SELECT popbus_wallet_request_id FROM public.pagamenti
    WHERE corsa_id=NEW.id AND popbus_wallet_request_id IS NOT NULL
  LOOP PERFORM public.popbus_hold_assert(r); END LOOP;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_hold_ride_consistency AFTER UPDATE ON public.corse
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_ride_deferred();
CREATE FUNCTION public.popbus_hold_booking_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r bigint;
BEGIN
  FOR r IN SELECT popbus_wallet_request_id FROM public.pagamenti
    WHERE prenotazione_id=NEW.id AND popbus_wallet_request_id IS NOT NULL
  LOOP PERFORM public.popbus_hold_assert(r); END LOOP;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_hold_booking_consistency AFTER UPDATE ON public.prenotazioni
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_booking_deferred();
COMMIT;
