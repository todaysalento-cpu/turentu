BEGIN;
SET LOCAL lock_timeout='5s';
-- Una riga autorizza solo il verso indicato. I riferimenti sono punti di
-- incontro proposti dall'operatore, mai coordinate inviate dal cliente.
CREATE TABLE public.popbus_direttrici_livello (
 livello text NOT NULL CHECK(livello IN ('L1','L2','L3')),
 origine bigint REFERENCES public.nodi_territoriali(id),
 destinazione bigint REFERENCES public.nodi_territoriali(id),
 salita geography(Point,4326) NOT NULL, discesa geography(Point,4326) NOT NULL,
 fermata_salita bigint, fermata_discesa bigint,
 attiva boolean NOT NULL DEFAULT false,
 PRIMARY KEY(livello,origine,destinazione), CHECK(origine<>destinazione),
 CHECK(ST_Distance(salita,discesa)>0),
 FOREIGN KEY(fermata_salita,origine) REFERENCES public.pixel_fermate(id,nodo_territoriale_id),
 FOREIGN KEY(fermata_discesa,destinazione) REFERENCES public.pixel_fermate(id,nodo_territoriale_id)
);
CREATE VIEW public.popbus_lati_livello AS
SELECT d.livello,d.origine,d.destinazione,p.ruolo,n.id nodo,n.evento_id,p.punto,
 ST_X(p.punto::geometry) lon,ST_Y(p.punto::geometry) lat,
 f.id fermata_id,coalesce(f.verificata,false) verificata,
 coalesce(f.nome,n.nome || ' · punto proposto ' || d.livello) nome
FROM public.popbus_direttrici_livello d
CROSS JOIN LATERAL (VALUES ('origine',d.origine,d.salita,d.fermata_salita),
 ('destinazione',d.destinazione,d.discesa,d.fermata_discesa)) p(ruolo,nodo,punto,fermata)
JOIN public.nodi_territoriali n ON n.id=p.nodo AND n.attivo
LEFT JOIN public.pixel_fermate f ON f.id=p.fermata AND f.nodo_territoriale_id=p.nodo
WHERE d.attiva AND NOT ST_IsEmpty(p.punto::geometry)
 AND (ST_X(p.punto::geometry)<>0 OR ST_Y(p.punto::geometry)<>0)
 AND n.nome !~* '^[[:space:]]*(\[TEST PIXEL\]|TEST PIXEL)'
 AND (p.fermata IS NULL OR (f.attiva AND f.google_place_id IS NULL
 AND ST_Equals(f.posizione::geometry,p.punto::geometry)
 AND d.livello=ANY(f.livelli_catalogo)
 AND f.nome !~* '^[[:space:]]*(\[TEST PIXEL\]|TEST PIXEL)'
 AND NOT EXISTS(SELECT FROM public.pixel_fermate_test_metadata t WHERE t.fermata_id=f.id)
 AND NOT EXISTS(SELECT FROM public.pixel_fermate_fonti t WHERE t.fermata_id=f.id AND t.stato_verifica='non_ammessa')
 AND (NOT EXISTS(SELECT FROM public.pixel_fermate_tratte t WHERE t.fermata_id=f.id)
 OR EXISTS(SELECT FROM public.pixel_fermate_tratte t WHERE t.fermata_id=f.id AND t.livello=d.livello
 AND t.origine_nodo_id=d.origine AND t.destinazione_nodo_id=d.destinazione
 AND t.ruolo=p.ruolo AND t.stato='operativa'))));
CREATE OR REPLACE FUNCTION public.popbus_punti_operativi_066(r public.richieste_pop_bus)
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

CREATE OR REPLACE FUNCTION public.popbus_punti_operativi(r public.richieste_pop_bus)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN r.territorio_snapshot->>'livello' IS NULL THEN public.popbus_punti_operativi_066(r)
 ELSE (r.stato_territoriale='validato' AND
 (SELECT count(*)=2 FROM public.popbus_lati_livello v
 WHERE v.origine=r.origine_nodo_territoriale_id AND v.destinazione=r.destinazione_nodo_territoriale_id
 AND v.livello=r.territorio_snapshot->>'livello' AND v.verificata
 AND v.fermata_id=CASE WHEN v.ruolo='origine' THEN r.origine_fermata_id ELSE r.destinazione_fermata_id END
 AND ST_Equals(v.punto::geometry,CASE WHEN v.ruolo='origine' THEN r.origine::geometry ELSE r.destinazione::geometry END)
 AND v.evento_id IS NOT DISTINCT FROM CASE WHEN (v.ruolo='origine')=(coalesce(r.origine_richiesta->>'evento_tratta','andata')='ritorno') THEN r.evento_id END)) IS TRUE END
$$;
COMMIT;
