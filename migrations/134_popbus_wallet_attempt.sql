-- DEVELOPMENT DRAFT. Shared idempotency registry extension for PopBus wallet holds.
-- Apply only after 130/131 and the isolated 133 hold draft in a disposable DB.
BEGIN;
ALTER TABLE public.booking_idempotency
  DROP CONSTRAINT booking_idempotency_payment_method_check,
  ADD CONSTRAINT booking_idempotency_payment_method_check
    CHECK(payment_method IN ('wallet','stripe','wallet_popbus')),
  ADD COLUMN popbus_request_id bigint REFERENCES public.popbus_wallet_hold(richiesta_id) ON DELETE RESTRICT,
  DROP CONSTRAINT booking_idempotency_completion_chk,
  ADD CONSTRAINT booking_idempotency_completion_chk CHECK (
    (stato = 'completata' AND payment_intent_id IS NOT NULL AND importo_cents IS NOT NULL AND completed_at IS NOT NULL
      AND ((payment_method='wallet_popbus' AND pending_id IS NULL AND popbus_request_id IS NOT NULL)
        OR (payment_method<>'wallet_popbus' AND pending_id IS NOT NULL AND popbus_request_id IS NULL)))
    OR (stato<>'completata' AND completed_at IS NULL AND popbus_request_id IS NULL)
  );
CREATE UNIQUE INDEX booking_idempotency_popbus_request_unique ON public.booking_idempotency(popbus_request_id) WHERE popbus_request_id IS NOT NULL;

CREATE FUNCTION public.popbus_hold_attempt_assert(rid bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE h public.popbus_wallet_hold%ROWTYPE; b public.booking_idempotency%ROWTYPE;
BEGIN
  SELECT * INTO h FROM public.popbus_wallet_hold WHERE richiesta_id=rid;
  IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_ATTEMPT_HOLD_MISSING'; END IF;
  SELECT * INTO b FROM public.booking_idempotency WHERE popbus_request_id=rid;
  IF NOT FOUND OR b.cliente_id IS DISTINCT FROM h.cliente_id
    OR b.request_id IS DISTINCT FROM h.request_token
    OR b.importo_cents IS DISTINCT FROM h.importo_cents
    OR b.payment_intent_id IS DISTINCT FROM 'popbus_hold:'||h.request_token::text
    OR b.payment_method <> 'wallet_popbus' OR b.stato <> 'completata' THEN
    RAISE EXCEPTION 'POPBUS_ATTEMPT_BINDING_MISMATCH';
  END IF;
  PERFORM public.popbus_hold_assert(rid);
END $$;

CREATE FUNCTION public.popbus_hold_attempt_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b public.booking_idempotency%ROWTYPE;
BEGIN
  IF NEW.payment_method <> 'wallet_popbus' THEN RETURN NULL; END IF;
  -- Deferred INSERT may have since been completed in this transaction.
  SELECT * INTO b FROM public.booking_idempotency
    WHERE cliente_id=NEW.cliente_id AND idempotency_key=NEW.idempotency_key;
  IF NOT FOUND OR b.stato <> 'completata' OR b.popbus_request_id IS NULL THEN
    RAISE EXCEPTION 'POPBUS_ATTEMPT_NOT_COMPLETED';
  END IF;
  PERFORM public.popbus_hold_attempt_assert(b.popbus_request_id); RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_hold_attempt_consistency AFTER INSERT OR UPDATE ON public.booking_idempotency
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_attempt_deferred();

CREATE FUNCTION public.popbus_hold_attempt_binding_deferred() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.popbus_hold_attempt_assert(NEW.richiesta_id); RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER popbus_hold_requires_attempt AFTER INSERT ON public.popbus_wallet_hold
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_attempt_binding_deferred();
COMMIT;
