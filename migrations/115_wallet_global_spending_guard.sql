BEGIN;
CREATE FUNCTION public.wallet_ledger_spending_guard() RETURNS trigger
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  saldo numeric;
  riservato numeric;
  propria_riserva bigint := 0;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'WALLET_ISOLATION_NOT_SUPPORTED';
  END IF;
  IF NEW.utente_id IS NULL OR NEW.importo IS NULL OR NEW.importo::text IN ('NaN','Infinity','-Infinity') OR NEW.importo = 0 OR NEW.importo <> round(NEW.importo,2) THEN
    RAISE EXCEPTION 'WALLET_INVALID_LEDGER_ENTRY';
  END IF;
  PERFORM id FROM public.utente WHERE id=NEW.utente_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'WALLET_USER_NOT_FOUND'; END IF;
  IF NEW.importo > 0 THEN RETURN NEW; END IF;
  SELECT COALESCE(SUM(importo)*100,0) INTO saldo FROM public.transazioni_wallet WHERE utente_id=NEW.utente_id;
  SELECT COALESCE(SUM(importo_cents),0) INTO riservato FROM public.wallet_riserve WHERE utente_id=NEW.utente_id AND stato='riservata';
  IF NEW.tipo='CATTURA_RISERVA' THEN
    SELECT importo_cents INTO propria_riserva FROM public.wallet_riserve WHERE id::text=NEW.riferimento_id AND utente_id=NEW.utente_id AND stato='riservata' FOR UPDATE;
    IF NOT FOUND OR -NEW.importo*100 > propria_riserva THEN
      RAISE EXCEPTION 'WALLET_INVALID_RESERVATION_CAPTURE';
    END IF;
  END IF;
  IF saldo < riservato OR saldo-riservato+propria_riserva < -NEW.importo*100 THEN
    RAISE EXCEPTION 'WALLET_INSUFFICIENT_AVAILABLE_FUNDS';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER wallet_ledger_spending_guard_trg
BEFORE INSERT ON public.transazioni_wallet
FOR EACH ROW EXECUTE FUNCTION public.wallet_ledger_spending_guard();
CREATE FUNCTION public.wallet_reservation_guard() RETURNS trigger
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  saldo numeric;
  riservato numeric;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'WALLET_ISOLATION_NOT_SUPPORTED'; END IF;
  PERFORM id FROM public.utente WHERE id=NEW.utente_id AND eliminato_il IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'WALLET_USER_UNAVAILABLE'; END IF;
  IF NEW.stato <> 'riservata' THEN RAISE EXCEPTION 'WALLET_INVALID_INITIAL_RESERVATION'; END IF;
  SELECT COALESCE(SUM(importo)*100,0) INTO saldo FROM public.transazioni_wallet WHERE utente_id=NEW.utente_id;
  SELECT COALESCE(SUM(importo_cents),0) INTO riservato FROM public.wallet_riserve WHERE utente_id=NEW.utente_id AND stato='riservata';
  IF saldo-riservato < NEW.importo_cents THEN RAISE EXCEPTION 'WALLET_INSUFFICIENT_AVAILABLE_FUNDS'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER wallet_reservation_guard_trg BEFORE INSERT ON public.wallet_riserve FOR EACH ROW EXECUTE FUNCTION public.wallet_reservation_guard();
CREATE FUNCTION public.wallet_capture_deferred_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tipo='CATTURA_RISERVA' THEN
    IF NOT EXISTS (SELECT 1 FROM public.wallet_riserve r WHERE r.id::text=NEW.riferimento_id AND r.utente_id=NEW.utente_id AND r.stato='catturata' AND r.transazione_id=NEW.id AND r.catturato_cents=-NEW.importo*100) THEN
      RAISE EXCEPTION 'WALLET_CAPTURE_NOT_RECONCILED';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER wallet_capture_deferred_trg AFTER INSERT ON public.transazioni_wallet DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.wallet_capture_deferred_guard();
CREATE FUNCTION public.wallet_reservation_transition_guard() RETURNS trigger
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'WALLET_ISOLATION_NOT_SUPPORTED'; END IF;
  PERFORM id FROM public.utente WHERE id=OLD.utente_id FOR UPDATE NOWAIT;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.utente_id IS DISTINCT FROM OLD.utente_id OR NEW.servizio IS DISTINCT FROM OLD.servizio OR NEW.riferimento_id IS DISTINCT FROM OLD.riferimento_id OR NEW.importo_cents IS DISTINCT FROM OLD.importo_cents OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'WALLET_RESERVATION_IMMUTABLE_FIELDS';
  END IF;
  IF OLD.stato <> 'riservata' OR NEW.stato NOT IN ('catturata','rilasciata','scaduta') THEN
    RAISE EXCEPTION 'WALLET_INVALID_RESERVATION_TRANSITION';
  END IF;
  IF NEW.stato='scaduta' AND (OLD.expires_at IS NULL OR OLD.expires_at > now()) THEN RAISE EXCEPTION 'WALLET_RESERVATION_NOT_EXPIRED'; END IF;
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN RAISE EXCEPTION 'WALLET_RESERVATION_EXPIRY_IMMUTABLE'; END IF;
  IF NEW.stato='catturata' AND NOT EXISTS (SELECT 1 FROM public.transazioni_wallet t WHERE t.id=NEW.transazione_id AND t.utente_id=NEW.utente_id AND t.tipo='CATTURA_RISERVA' AND t.riferimento_id=NEW.id::text AND t.importo*100=-NEW.catturato_cents) THEN
    RAISE EXCEPTION 'WALLET_CAPTURE_LEDGER_MISMATCH';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER wallet_reservation_transition_trg BEFORE UPDATE ON public.wallet_riserve FOR EACH ROW EXECUTE FUNCTION public.wallet_reservation_transition_guard();
CREATE FUNCTION public.wallet_immutable_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'WALLET_IMMUTABLE_RECORD' USING ERRCODE='55000';
END;
$$;
CREATE TRIGGER wallet_immutable_guard_trg BEFORE UPDATE OR DELETE ON public.transazioni_wallet FOR EACH ROW EXECUTE FUNCTION public.wallet_immutable_guard();
CREATE TRIGGER wallet_reservation_delete_guard_trg BEFORE DELETE ON public.wallet_riserve FOR EACH ROW EXECUTE FUNCTION public.wallet_immutable_guard();
CREATE TRIGGER wallet_ledger_truncate_guard_trg BEFORE TRUNCATE ON public.transazioni_wallet FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_immutable_guard();
CREATE TRIGGER wallet_reservation_truncate_guard_trg BEFORE TRUNCATE ON public.wallet_riserve FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_immutable_guard();
COMMIT;
