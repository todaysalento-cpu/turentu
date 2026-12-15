BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Solo il perimetro operativo L1 e i punti evento verificati.
CREATE OR REPLACE FUNCTION public.popbus_punti_operativi(r public.richieste_pop_bus)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT (r.stato_territoriale='validato' AND r.origine_fermata_id<>r.destinazione_fermata_id
 AND r.origine_nodo_territoriale_id<>r.destinazione_nodo_territoriale_id
 AND (SELECT count(*)=2 AND count(n.evento_id)=CASE WHEN r.evento_id IS NULL THEN 0 ELSE 1 END
 FROM (VALUES (r.origine_fermata_id,r.origine_nodo_territoriale_id),
              (r.destinazione_fermata_id,r.destinazione_nodo_territoriale_id)) AS p(id,nodo)
 JOIN public.pixel_fermate f ON f.id=p.id AND f.nodo_territoriale_id=p.nodo
 JOIN public.nodi_territoriali n ON n.id=p.nodo AND n.attivo
 WHERE f.attiva AND f.verificata AND f.google_place_id IS NULL
 AND f.posizione IS NOT NULL AND NOT ST_IsEmpty(f.posizione::geometry)
 AND (ST_X(f.posizione::geometry)<>0 OR ST_Y(f.posizione::geometry)<>0)
 AND (n.evento_id IS NULL OR n.evento_id=r.evento_id)
 AND (f.livelli_catalogo=ARRAY['L1']::text[] OR (n.evento_id IS NOT NULL AND cardinality(f.livelli_catalogo)=0))
 AND f.nome !~* '^[[:space:]]*(\[TEST PIXEL\]|TEST PIXEL)'
 AND NOT EXISTS (SELECT FROM public.pixel_fermate_test_metadata t WHERE t.fermata_id=f.id)
 AND NOT EXISTS (SELECT FROM public.pixel_fermate_fonti ff WHERE ff.fermata_id=f.id AND ff.stato_verifica='non_ammessa')
 AND NOT EXISTS (SELECT FROM public.pixel_fermate_tratte t WHERE t.fermata_id=f.id))) IS TRUE
$$;

CREATE OR REPLACE FUNCTION public.popbus_guard_corrente() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='richieste_pop_bus' THEN
   IF NOT public.popbus_punti_operativi(NEW) THEN RAISE EXCEPTION 'POPBUS_PUNTI_NON_OPERATIVI'; END IF;
 ELSIF TG_TABLE_NAME='pagamenti' THEN
   IF EXISTS (SELECT FROM public.richieste_pop_bus r WHERE r.payment_intent_id=NEW.stripe_payment_intent
     AND r.stato IN ('in_attesa','in_lavorazione') AND NOT public.popbus_punti_operativi(r))
   THEN RAISE EXCEPTION 'POPBUS_PUNTI_NON_OPERATIVI'; END IF;
 ELSE
   IF EXISTS (SELECT FROM public.richieste_pop_bus r WHERE r.id=NEW.richiesta_id AND NOT public.popbus_punti_operativi(r))
   THEN RAISE EXCEPTION 'POPBUS_PUNTI_NON_OPERATIVI'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER verifica_corrente_popbus BEFORE UPDATE OF stato,corsa_id ON public.richieste_pop_bus
 FOR EACH ROW WHEN ((NEW.stato IS DISTINCT FROM OLD.stato AND NEW.stato IN ('in_lavorazione','convertita'))
 OR (OLD.corsa_id IS NULL AND NEW.corsa_id IS NOT NULL)) EXECUTE FUNCTION public.popbus_guard_corrente();
CREATE OR REPLACE TRIGGER verifica_corrente_associazione BEFORE INSERT OR UPDATE OF richiesta_id,attiva
 ON public.popbus_attivazione_richieste FOR EACH ROW WHEN (NEW.attiva IS TRUE) EXECUTE FUNCTION public.popbus_guard_corrente();
CREATE OR REPLACE TRIGGER verifica_corrente_pagamento BEFORE INSERT OR UPDATE OF stripe_payment_intent
 ON public.pagamenti FOR EACH ROW EXECUTE FUNCTION public.popbus_guard_corrente();
COMMIT;
