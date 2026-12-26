-- Separate the stored accounting environments; never relabel a synthetic checkout as live.
BEGIN;
ALTER TABLE public.wallet_checkout_extended ADD COLUMN ambiente_checkout text NOT NULL DEFAULT 'TEST' CHECK(ambiente_checkout IN ('TEST','LIVE'));
CREATE FUNCTION public.wallet_extended_environment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ambiente text;
BEGIN
 IF TG_OP='UPDATE' THEN
   IF NEW.ambiente_checkout IS DISTINCT FROM OLD.ambiente_checkout THEN RAISE EXCEPTION 'WALLET_EXTENDED_ENVIRONMENT_IMMUTABLE'; END IF;
   RETURN NEW;
 END IF;
 IF NEW.operativa THEN
   SELECT ambiente_operativo INTO ambiente FROM public.utente WHERE id=NEW.cliente_id AND eliminato_il IS NULL FOR SHARE;
   IF NOT FOUND OR (NEW.ambiente_checkout='TEST' AND ambiente IS DISTINCT FROM 'test') OR (NEW.ambiente_checkout='LIVE' AND (ambiente IS NULL OR ambiente NOT IN ('produzione','non_classificato'))) THEN RAISE EXCEPTION 'WALLET_EXTENDED_ENVIRONMENT_ACCOUNT_MISMATCH'; END IF;
 ELSIF NEW.ambiente_checkout='LIVE' THEN RAISE EXCEPTION 'WALLET_EXTENDED_LIVE_STAGE_FORBIDDEN'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wallet_extended_environment_guard BEFORE INSERT OR UPDATE ON public.wallet_checkout_extended FOR EACH ROW EXECUTE FUNCTION public.wallet_extended_environment_guard();
CREATE VIEW public.wallet_extended_contabilita_live AS SELECT a.* FROM public.wallet_extended_contabilita a JOIN public.wallet_checkout_extended w ON w.id=a.checkout_id WHERE w.ambiente_checkout='LIVE';
CREATE VIEW public.wallet_extended_compensazioni_live AS SELECT a.* FROM public.wallet_extended_compensazioni a JOIN public.wallet_checkout_extended w ON w.id=a.checkout_id WHERE w.ambiente_checkout='LIVE';
COMMIT;
