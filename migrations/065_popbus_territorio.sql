BEGIN;
ALTER TABLE public.richieste_pop_bus ADD COLUMN IF NOT EXISTS stato_territoriale text NOT NULL DEFAULT 'validato';
ALTER TABLE public.richieste_pop_bus ADD COLUMN IF NOT EXISTS territorio_snapshot jsonb;
-- Existing rows keep their historical eligibility. Only new provisional quotes carry a snapshot.
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='popbus_territorio_guard' AND conrelid='public.richieste_pop_bus'::regclass) THEN
 ALTER TABLE public.richieste_pop_bus ADD CONSTRAINT popbus_territorio_guard CHECK (
  stato_territoriale='validato' OR
  (stato_territoriale IN ('parziale','provvisorio','scaduto') AND territorio_snapshot IS NOT NULL
   AND corsa_id IS NULL AND stato IN ('in_attesa','annullata','scaduta')
   AND conferma_entro IS NOT NULL AND payment_intent_id IS NOT NULL AND payment_intent_id NOT LIKE 'wallet%'));
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS richieste_territorio_pending ON public.richieste_pop_bus(conferma_entro,id)
 WHERE stato_territoriale IN ('parziale','provvisorio');
CREATE OR REPLACE FUNCTION public.popbus_blocca_territorio() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='pagamenti' THEN
   IF EXISTS(SELECT FROM public.richieste_pop_bus r WHERE r.payment_intent_id=NEW.stripe_payment_intent
     AND r.stato_territoriale<>'validato') THEN RAISE EXCEPTION 'POPBUS_TERRITORIO_NON_VALIDATO'; END IF;
 ELSE
   IF EXISTS(SELECT FROM public.richieste_pop_bus r WHERE r.id=NEW.richiesta_id
     AND r.stato_territoriale<>'validato') THEN RAISE EXCEPTION 'POPBUS_TERRITORIO_NON_VALIDATO'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER popbus_guard_territorio BEFORE INSERT OR UPDATE OF richiesta_id,attiva
 ON public.popbus_attivazione_richieste FOR EACH ROW EXECUTE FUNCTION public.popbus_blocca_territorio();
CREATE OR REPLACE TRIGGER pagamento_guard_territorio BEFORE INSERT OR UPDATE OF stripe_payment_intent
 ON public.pagamenti FOR EACH ROW EXECUTE FUNCTION public.popbus_blocca_territorio();
CREATE OR REPLACE VIEW public.popbus_punti_da_validare AS
 SELECT punto.id AS fermata_id, count(*) AS richieste, sum(r.posti_richiesti) AS posti_tratta,
 min(r.conferma_entro) AS prima_scadenza
 FROM public.richieste_pop_bus r CROSS JOIN LATERAL
 (VALUES(r.origine_fermata_id),(r.destinazione_fermata_id)) punto(id)
 JOIN public.pixel_fermate f ON f.id=punto.id
 WHERE r.stato='in_attesa' AND r.stato_territoriale IN ('parziale','provvisorio')
 AND r.conferma_entro>now() AND f.verificata IS NOT TRUE GROUP BY punto.id;
COMMIT;
