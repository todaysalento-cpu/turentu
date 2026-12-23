BEGIN;

CREATE FUNCTION public.ar_quote_immutability_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'AR_QUOTE_ISOLATION_UNSUPPORTED' USING ERRCODE='25000';
  END IF;
  IF NEW.payment_intent_andata IS NOT NULL OR NEW.payment_intent_ritorno IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.ar_pagamenti WHERE ar_group_id=OLD.id) THEN
      RAISE EXCEPTION 'AR_LEGACY_REFERENCE_FORBIDDEN' USING ERRCODE='55000';
    END IF;
  END IF;
  IF ROW(NEW.prezzo_andata_cents,NEW.prezzo_ritorno_cents,NEW.andata_tipo,NEW.ritorno_tipo,NEW.cliente_id) IS DISTINCT FROM ROW(OLD.prezzo_andata_cents,OLD.prezzo_ritorno_cents,OLD.andata_tipo,OLD.ritorno_tipo,OLD.cliente_id) THEN
    IF EXISTS (SELECT 1 FROM public.ar_pagamenti WHERE ar_group_id=OLD.id) THEN
      RAISE EXCEPTION 'AR_ORIGINAL_QUOTE_IMMUTABLE' USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ar_quote_immutability_trg BEFORE UPDATE ON public.ar_gruppi FOR EACH ROW EXECUTE FUNCTION public.ar_quote_immutability_guard();

CREATE FUNCTION public.ar_quote_payment_binding_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  g public.ar_gruppi%ROWTYPE;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'AR_QUOTE_ISOLATION_UNSUPPORTED' USING ERRCODE='25000';
  END IF;
  SELECT * INTO g FROM public.ar_gruppi WHERE id=NEW.ar_group_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'AR_QUOTE_NOT_FOUND'; END IF;
  IF g.cliente_id IS DISTINCT FROM NEW.cliente_id THEN RAISE EXCEPTION 'AR_QUOTE_OWNER_MISMATCH'; END IF;
  IF g.prezzo_andata_cents IS NULL OR g.prezzo_ritorno_cents IS NULL OR g.prezzo_andata_cents<=0 OR g.prezzo_ritorno_cents<=0 THEN RAISE EXCEPTION 'AR_INVALID_ORIGINAL_QUOTE'; END IF;
  IF NEW.importo_autorizzabile_cents IS DISTINCT FROM (g.prezzo_andata_cents::bigint+g.prezzo_ritorno_cents::bigint) THEN RAISE EXCEPTION 'AR_QUOTE_AMOUNT_MISMATCH'; END IF;
  IF g.stato<>'preparazione' THEN RAISE EXCEPTION 'AR_QUOTE_STATE_INVALID'; END IF;
  IF g.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'AR_QUOTE_EXPIRED'; END IF;
  IF g.payment_intent_andata IS NOT NULL OR g.payment_intent_ritorno IS NOT NULL THEN RAISE EXCEPTION 'AR_LEGACY_PAYMENT_CONFLICT'; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ar_quote_payment_binding_trg BEFORE INSERT ON public.ar_pagamenti FOR EACH ROW EXECUTE FUNCTION public.ar_quote_payment_binding_guard();

COMMIT;
