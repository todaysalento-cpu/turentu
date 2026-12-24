-- DEVELOPMENT DRAFT. Durable cancellation intent for a pending operator offer.
-- No funds are released while an active offer can still reference the request.
BEGIN;
ALTER TABLE public.popbus_wallet_hold ADD CONSTRAINT popbus_wallet_hold_owner_unique UNIQUE(richiesta_id,cliente_id);
CREATE TABLE public.popbus_wallet_cancel_queue (
  richiesta_id bigint PRIMARY KEY,
  cliente_id integer NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(richiesta_id,cliente_id) REFERENCES public.popbus_wallet_hold(richiesta_id,cliente_id) ON DELETE RESTRICT
);
CREATE TRIGGER popbus_wallet_cancel_queue_immutable BEFORE UPDATE OR DELETE ON public.popbus_wallet_cancel_queue
  FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_forbid_mutation();
CREATE TRIGGER popbus_wallet_cancel_queue_truncate BEFORE TRUNCATE ON public.popbus_wallet_cancel_queue
  FOR EACH STATEMENT EXECUTE FUNCTION public.popbus_hold_forbid_mutation();
CREATE FUNCTION public.popbus_wallet_cancel_queue_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(734021,1) THEN RAISE EXCEPTION 'POPBUS_HOLD_OFFER_BUSY'; END IF;
  PERFORM id FROM public.utente WHERE id=NEW.cliente_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'POPBUS_HOLD_OWNER_NOT_FOUND'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.richieste_pop_bus WHERE id=NEW.richiesta_id AND cliente_id=NEW.cliente_id
    AND stato IN ('in_attesa','in_lavorazione') AND corsa_id IS NULL) THEN
    RAISE EXCEPTION 'POPBUS_HOLD_CANCEL_REQUEST_CLOSED';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER popbus_wallet_cancel_queue_guard BEFORE INSERT ON public.popbus_wallet_cancel_queue
  FOR EACH ROW EXECUTE FUNCTION public.popbus_wallet_cancel_queue_insert();

CREATE FUNCTION public.popbus_hold_cancel_conversion_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payment_intent_id LIKE 'popbus_hold:%' AND
     ((NEW.stato IS DISTINCT FROM OLD.stato AND NEW.stato IN ('in_lavorazione','convertita'))
      OR (OLD.corsa_id IS NULL AND NEW.corsa_id IS NOT NULL)) AND
     EXISTS(SELECT 1 FROM public.popbus_wallet_cancel_queue WHERE richiesta_id=NEW.id) THEN
    RAISE EXCEPTION 'POPBUS_HOLD_CANCELLATION_PENDING';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER popbus_hold_cancel_conversion BEFORE UPDATE OF stato,corsa_id ON public.richieste_pop_bus
  FOR EACH ROW EXECUTE FUNCTION public.popbus_hold_cancel_conversion_guard();
COMMIT;
