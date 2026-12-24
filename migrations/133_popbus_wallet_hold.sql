-- PopBus Wallet: apply after baseline 132, with POPBUS_WALLET_ENABLED OFF.
-- 133 alone intentionally denies conversion/capture; apply 134-136 in sequence before enabling.
BEGIN;
CREATE TABLE public.popbus_wallet_hold (
  richiesta_id bigint PRIMARY KEY REFERENCES public.richieste_pop_bus(id) ON DELETE RESTRICT,
  cliente_id integer NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
  request_token uuid NOT NULL UNIQUE,
  reservation_id uuid NOT NULL UNIQUE,
  importo_cents bigint NOT NULL CHECK(importo_cents BETWEEN 1 AND 9007199254740991),
  servizio text GENERATED ALWAYS AS ('popbus_single'::text) STORED,
  riferimento text GENERATED ALWAYS AS (request_token::text) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(reservation_id,cliente_id,servizio,riferimento,importo_cents)
     REFERENCES public.wallet_riserve(id,utente_id,servizio,riferimento_id,importo_cents) ON DELETE RESTRICT
);
CREATE FUNCTION public.popbus_hold_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'POPBUS_HOLD_IMMUTABLE';
END $$;
CREATE TRIGGER popbus_hold_immutable BEFORE UPDATE OR DELETE ON public.popbus_wallet_hold
  FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_forbid_mutation();
CREATE TRIGGER popbus_hold_truncate BEFORE TRUNCATE ON public.popbus_wallet_hold
  FOR EACH STATEMENT EXECUTE FUNCTION public.popbus_hold_forbid_mutation();

CREATE FUNCTION public.popbus_hold_assert(p_request bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  req public.richieste_pop_bus%ROWTYPE;
  b public.popbus_wallet_hold%ROWTYPE;
  res public.wallet_riserve%ROWTYPE;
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
    OR b.importo_cents IS DISTINCT FROM req.prezzo*100
    OR b.importo_cents IS DISTINCT FROM req.prezzo_massimo_autorizzato*100
    OR req.conferma_entro IS NULL OR req.ar_vincolata IS TRUE OR req.ar_group_id IS NOT NULL THEN
    RAISE EXCEPTION 'POPBUS_HOLD_REQUEST_BINDING_MISMATCH';
  END IF;
  SELECT * INTO res FROM public.wallet_riserve WHERE id=b.reservation_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_HOLD_RESERVATION_NOT_FOUND'; END IF;
  -- Draft: no captured/converted request is legal until the real settlement is integrated.
  IF req.corsa_id IS NOT NULL OR req.stato IS NULL OR req.stato NOT IN ('in_attesa','annullata','scaduta') THEN
    RAISE EXCEPTION 'POPBUS_HOLD_CONVERSION_NOT_ENABLED';
  END IF;
  IF req.stato='in_attesa' THEN
    IF res.stato <> 'riservata' OR req.stato_territoriale IS NULL OR req.stato_territoriale NOT IN ('validato','parziale','provvisorio') THEN
      RAISE EXCEPTION 'POPBUS_HOLD_ACTIVE_REQUIRED';
    END IF;
  ELSIF res.stato <> 'rilasciata' THEN
    RAISE EXCEPTION 'POPBUS_HOLD_RELEASE_REQUIRED';
  END IF;
END $$;

CREATE FUNCTION public.popbus_hold_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.payment_intent_id LIKE 'popbus_hold:%' THEN
    IF ROW(NEW.id,NEW.request_id,NEW.cliente_id,NEW.prezzo,NEW.prezzo_massimo_autorizzato,
           NEW.payment_intent_id,NEW.conferma_entro,NEW.ar_group_id,NEW.ar_vincolata)
       IS DISTINCT FROM ROW(OLD.id,OLD.request_id,OLD.cliente_id,OLD.prezzo,OLD.prezzo_massimo_autorizzato,
                            OLD.payment_intent_id,OLD.conferma_entro,OLD.ar_group_id,OLD.ar_vincolata) THEN
      RAISE EXCEPTION 'POPBUS_HOLD_REQUEST_IMMUTABLE';
    END IF;
    IF OLD.stato IN ('annullata','scaduta') AND NEW.stato IS DISTINCT FROM OLD.stato THEN
      RAISE EXCEPTION 'POPBUS_HOLD_TERMINAL_REQUEST';
    END IF;
  END IF;
  IF NEW.payment_intent_id LIKE 'popbus_hold:%' THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'POPBUS_HOLD_ISOLATION_UNSUPPORTED';
    END IF;
    PERFORM id FROM public.utente WHERE id=NEW.cliente_id FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_HOLD_OWNER_NOT_FOUND'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER popbus_hold_request_identity BEFORE INSERT OR UPDATE ON public.richieste_pop_bus
  FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_request_guard();

CREATE FUNCTION public.popbus_hold_request_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.popbus_hold_assert(NEW.id); RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_hold_request_consistency AFTER INSERT OR UPDATE ON public.richieste_pop_bus
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_request_deferred();

CREATE FUNCTION public.popbus_hold_binding_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.popbus_hold_assert(NEW.richiesta_id); RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_hold_binding_consistency AFTER INSERT ON public.popbus_wallet_hold
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_binding_deferred();

CREATE FUNCTION public.popbus_hold_reservation_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rid bigint;
BEGIN
  IF NEW.servizio <> 'popbus_single' THEN RETURN NULL; END IF;
  SELECT richiesta_id INTO rid FROM public.popbus_wallet_hold WHERE reservation_id=NEW.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_HOLD_ORPHAN_RESERVATION'; END IF;
  PERFORM public.popbus_hold_assert(rid); RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_hold_reservation_consistency AFTER INSERT OR UPDATE ON public.wallet_riserve
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_reservation_deferred();
COMMIT;
