BEGIN;
CREATE TABLE public.ar_pagamenti (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 ar_group_id uuid NOT NULL UNIQUE REFERENCES public.ar_gruppi(id) ON DELETE RESTRICT,
 cliente_id integer NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
 metodo text NOT NULL CHECK (metodo IN ('stripe','wallet')),
 currency text NOT NULL DEFAULT 'eur' CHECK (currency='eur'),
 importo_autorizzabile_cents bigint NOT NULL CHECK (importo_autorizzabile_cents BETWEEN 1 AND 9007199254740991),
 importo_autorizzato_cents bigint NOT NULL DEFAULT 0,
 importo_catturato_cents bigint NOT NULL DEFAULT 0,
 stripe_payment_intent text UNIQUE,
 wallet_reservation_id uuid UNIQUE REFERENCES public.wallet_riserve(id) ON DELETE RESTRICT,
 capture_before timestamptz,
 stato text NOT NULL DEFAULT 'preparazione',
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK (importo_autorizzato_cents BETWEEN 0 AND importo_autorizzabile_cents),
 CHECK (importo_catturato_cents BETWEEN 0 AND importo_autorizzato_cents),
 CHECK (stato IN ('preparazione','in_autorizzazione','autorizzato','cattura_in_corso','catturato','annullato','scaduto','riconciliazione','errore')),
 CHECK ((metodo='stripe' AND wallet_reservation_id IS NULL) OR (metodo='wallet' AND stripe_payment_intent IS NULL AND capture_before IS NULL)),
 CHECK (stripe_payment_intent IS NULL OR length(trim(stripe_payment_intent))>0),
 CHECK (stato NOT IN ('autorizzato','cattura_in_corso','catturato') OR (importo_autorizzato_cents>0 AND ((metodo='stripe' AND stripe_payment_intent IS NOT NULL AND capture_before IS NOT NULL) OR (metodo='wallet' AND wallet_reservation_id IS NOT NULL)))),
 CHECK (stato<>'catturato' OR importo_catturato_cents>0)
 );
CREATE INDEX ar_pagamenti_cliente_idx ON public.ar_pagamenti(cliente_id);
CREATE INDEX ar_pagamenti_stato_idx ON public.ar_pagamenti(stato);
ALTER TABLE public.ar_gruppi ADD CONSTRAINT ar_gruppi_id_cliente_unique UNIQUE (id,cliente_id);
ALTER TABLE public.wallet_riserve ADD CONSTRAINT wallet_riserve_id_utente_unique UNIQUE (id,utente_id);
ALTER TABLE public.ar_pagamenti ADD CONSTRAINT ar_pagamenti_group_owner_fk FOREIGN KEY (ar_group_id,cliente_id) REFERENCES public.ar_gruppi(id,cliente_id) ON DELETE RESTRICT;
ALTER TABLE public.ar_pagamenti ADD CONSTRAINT ar_pagamenti_wallet_owner_fk FOREIGN KEY (wallet_reservation_id,cliente_id) REFERENCES public.wallet_riserve(id,utente_id) ON DELETE RESTRICT;
ALTER TABLE public.wallet_riserve ADD CONSTRAINT wallet_riserve_binding_unique UNIQUE (id,utente_id,servizio,riferimento_id,importo_cents);
ALTER TABLE public.ar_pagamenti ADD COLUMN wallet_servizio text GENERATED ALWAYS AS ('viaggi_ar'::text) STORED;
ALTER TABLE public.ar_pagamenti ADD COLUMN wallet_riferimento text GENERATED ALWAYS AS (ar_group_id::text) STORED;
ALTER TABLE public.ar_pagamenti ADD CONSTRAINT ar_pagamenti_wallet_binding_fk FOREIGN KEY (wallet_reservation_id,cliente_id,wallet_servizio,wallet_riferimento,importo_autorizzabile_cents) REFERENCES public.wallet_riserve(id,utente_id,servizio,riferimento_id,importo_cents) ON DELETE RESTRICT;
ALTER TABLE public.ar_pagamenti ADD CONSTRAINT ar_pagamenti_wallet_authorized_amount_check CHECK (metodo<>'wallet' OR importo_autorizzato_cents IN (0,importo_autorizzabile_cents));
CREATE FUNCTION public.ar_payment_identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF ROW(NEW.id,NEW.ar_group_id,NEW.cliente_id,NEW.metodo,NEW.currency,NEW.importo_autorizzabile_cents,NEW.created_at) IS DISTINCT FROM ROW(OLD.id,OLD.ar_group_id,OLD.cliente_id,OLD.metodo,OLD.currency,OLD.importo_autorizzabile_cents,OLD.created_at) THEN
  RAISE EXCEPTION 'AR_PAYMENT_IDENTITY_IMMUTABLE' USING ERRCODE='55000';
 END IF;
 IF OLD.stripe_payment_intent IS NOT NULL AND NEW.stripe_payment_intent IS DISTINCT FROM OLD.stripe_payment_intent THEN
  RAISE EXCEPTION 'AR_STRIPE_REFERENCE_IMMUTABLE' USING ERRCODE='55000';
 END IF;
 IF OLD.wallet_reservation_id IS NOT NULL AND NEW.wallet_reservation_id IS DISTINCT FROM OLD.wallet_reservation_id THEN
  RAISE EXCEPTION 'AR_WALLET_REFERENCE_IMMUTABLE' USING ERRCODE='55000';
 END IF;
 NEW.updated_at=now();
 RETURN NEW;
END;
$$;
CREATE TRIGGER ar_payment_identity_guard_trg BEFORE UPDATE ON public.ar_pagamenti FOR EACH ROW EXECUTE FUNCTION public.ar_payment_identity_guard();
CREATE FUNCTION public.ar_payment_transition_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.stato IS DISTINCT FROM OLD.stato AND NOT ((OLD.stato='preparazione' AND NEW.stato IN ('in_autorizzazione','annullato','errore')) OR (OLD.stato='in_autorizzazione' AND NEW.stato IN ('autorizzato','annullato','scaduto','riconciliazione','errore')) OR (OLD.stato='autorizzato' AND NEW.stato IN ('cattura_in_corso','annullato','scaduto','riconciliazione')) OR (OLD.stato='cattura_in_corso' AND NEW.stato IN ('catturato','riconciliazione')) OR (OLD.stato='riconciliazione' AND NEW.stato IN ('autorizzato','catturato','annullato','scaduto')) OR (OLD.stato='errore' AND NEW.stato IN ('riconciliazione'))) THEN
  RAISE EXCEPTION 'AR_PAYMENT_INVALID_TRANSITION' USING ERRCODE='55000';
 END IF;
 IF OLD.importo_autorizzato_cents>0 AND NEW.importo_autorizzato_cents IS DISTINCT FROM OLD.importo_autorizzato_cents THEN
  RAISE EXCEPTION 'AR_AUTHORIZED_AMOUNT_IMMUTABLE' USING ERRCODE='55000';
 END IF;
 IF OLD.importo_catturato_cents>0 AND NEW.importo_catturato_cents IS DISTINCT FROM OLD.importo_catturato_cents THEN
  RAISE EXCEPTION 'AR_CAPTURED_AMOUNT_IMMUTABLE' USING ERRCODE='55000';
 END IF;
 IF NEW.importo_catturato_cents>0 AND NEW.stato<>'catturato' THEN
  RAISE EXCEPTION 'AR_CAPTURE_STATE_MISMATCH' USING ERRCODE='55000';
 END IF;
 IF OLD.capture_before IS NOT NULL AND NEW.capture_before IS DISTINCT FROM OLD.capture_before THEN
  RAISE EXCEPTION 'AR_CAPTURE_DEADLINE_IMMUTABLE' USING ERRCODE='55000';
 END IF;
 IF OLD.stato IN ('catturato','annullato','scaduto') AND ROW(NEW.importo_autorizzato_cents,NEW.importo_catturato_cents,NEW.stripe_payment_intent,NEW.wallet_reservation_id,NEW.capture_before) IS DISTINCT FROM ROW(OLD.importo_autorizzato_cents,OLD.importo_catturato_cents,OLD.stripe_payment_intent,OLD.wallet_reservation_id,OLD.capture_before) THEN
  RAISE EXCEPTION 'AR_TERMINAL_PAYMENT_IMMUTABLE' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER ar_payment_transition_guard_trg BEFORE UPDATE ON public.ar_pagamenti FOR EACH ROW EXECUTE FUNCTION public.ar_payment_transition_guard();
CREATE FUNCTION public.ar_payment_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.stato<>'preparazione' OR NEW.importo_autorizzato_cents<>0 OR NEW.importo_catturato_cents<>0 OR NEW.stripe_payment_intent IS NOT NULL OR NEW.wallet_reservation_id IS NOT NULL OR NEW.capture_before IS NOT NULL THEN
  RAISE EXCEPTION 'AR_PAYMENT_INVALID_INITIAL_STATE' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END;
$$;
CREATE FUNCTION public.ar_payment_removal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'AR_PAYMENT_REMOVAL_FORBIDDEN' USING ERRCODE='55000';
END;
$$;
CREATE TRIGGER ar_payment_insert_guard_trg BEFORE INSERT ON public.ar_pagamenti FOR EACH ROW EXECUTE FUNCTION public.ar_payment_insert_guard();
CREATE TRIGGER ar_payment_delete_guard_trg BEFORE DELETE ON public.ar_pagamenti FOR EACH ROW EXECUTE FUNCTION public.ar_payment_removal_guard();
CREATE TRIGGER ar_payment_truncate_guard_trg BEFORE TRUNCATE ON public.ar_pagamenti FOR EACH STATEMENT EXECUTE FUNCTION public.ar_payment_removal_guard();
CREATE FUNCTION public.ar_assert_wallet_consistency(p_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE AS $$
DECLARE
 p public.ar_pagamenti%ROWTYPE;
 r public.wallet_riserve%ROWTYPE;
BEGIN
 SELECT * INTO p FROM public.ar_pagamenti WHERE id=p_id;
 IF NOT FOUND OR p.metodo<>'wallet' THEN RETURN; END IF;
 IF p.wallet_reservation_id IS NULL THEN
  IF p.stato IN ('autorizzato','cattura_in_corso','catturato') OR p.importo_autorizzato_cents<>0 OR p.importo_catturato_cents<>0 THEN
   RAISE EXCEPTION 'AR_WALLET_RESERVATION_REQUIRED';
  END IF;
  RETURN;
 END IF;
 SELECT * INTO r FROM public.wallet_riserve WHERE id=p.wallet_reservation_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'AR_WALLET_RESERVATION_REQUIRED'; END IF;
 IF p.stato='preparazione' THEN RAISE EXCEPTION 'AR_WALLET_PREPARATION_MISMATCH'; END IF;
 IF p.stato IN ('in_autorizzazione','autorizzato','cattura_in_corso') AND r.stato<>'riservata' THEN
  RAISE EXCEPTION 'AR_WALLET_ACTIVE_RESERVATION_REQUIRED';
 END IF;
 IF p.stato='catturato' THEN
  IF r.stato<>'catturata' OR r.catturato_cents<>p.importo_catturato_cents THEN
   RAISE EXCEPTION 'AR_WALLET_CAPTURE_MISMATCH';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.transazioni_wallet t WHERE t.id=r.transazione_id AND t.utente_id=p.cliente_id AND t.tipo='CATTURA_RISERVA' AND t.riferimento_id=r.id::text AND t.importo*100=-p.importo_catturato_cents) THEN
   RAISE EXCEPTION 'AR_WALLET_LEDGER_MISMATCH';
  END IF;
 END IF;
 IF p.stato='annullato' AND r.stato<>'rilasciata' THEN RAISE EXCEPTION 'AR_WALLET_RELEASE_REQUIRED'; END IF;
 IF p.stato='scaduto' AND r.stato NOT IN ('scaduta','rilasciata') THEN RAISE EXCEPTION 'AR_WALLET_EXPIRY_MISMATCH'; END IF;
 IF p.stato IN ('errore','riconciliazione') AND r.stato='catturata' THEN RAISE EXCEPTION 'AR_WALLET_CAPTURE_RECONCILIATION_REQUIRED'; END IF;
END;
$$;
CREATE FUNCTION public.ar_wallet_serialization_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
BEGIN
 IF NEW.metodo<>'wallet' THEN RETURN NEW; END IF;
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'AR_WALLET_ISOLATION_NOT_SUPPORTED';
 END IF;
 PERFORM id FROM public.utente WHERE id=NEW.cliente_id FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'AR_WALLET_USER_NOT_FOUND'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER ar_wallet_serialization_guard_trg BEFORE INSERT OR UPDATE ON public.ar_pagamenti FOR EACH ROW EXECUTE FUNCTION public.ar_wallet_serialization_guard();
CREATE FUNCTION public.ar_wallet_payment_deferred_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
BEGIN
 PERFORM public.ar_assert_wallet_consistency(NEW.id);
 RETURN NULL;
END;
$$;
CREATE FUNCTION public.ar_wallet_reservation_deferred_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
DECLARE
 p_id uuid;
BEGIN
 IF NEW.servizio<>'viaggi_ar' THEN RETURN NULL; END IF;
 SELECT id INTO p_id FROM public.ar_pagamenti WHERE wallet_reservation_id=NEW.id;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'AR_WALLET_ORPHAN_RESERVATION' USING ERRCODE='23514';
 END IF;
 PERFORM public.ar_assert_wallet_consistency(p_id);
 RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER ar_wallet_payment_deferred_trg AFTER INSERT OR UPDATE ON public.ar_pagamenti DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.ar_wallet_payment_deferred_guard();
CREATE CONSTRAINT TRIGGER ar_wallet_reservation_deferred_trg AFTER INSERT OR UPDATE ON public.wallet_riserve DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.ar_wallet_reservation_deferred_guard();
COMMIT;
