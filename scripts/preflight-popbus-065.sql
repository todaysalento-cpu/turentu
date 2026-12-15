BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout='15s';
SELECT current_database(), current_setting('server_version') AS versione;
SELECT t.relname, c.conname,pg_get_constraintdef(c.oid) AS vincolo
FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
WHERE t.relnamespace='public'::regnamespace AND t.relname='richieste_pop_bus'
AND c.contype IN ('c','f','u') ORDER BY c.conname;
SELECT t.relname, g.tgname, g.tgenabled, g.tgfoid::regproc AS funzione
FROM pg_trigger g JOIN pg_class t ON t.oid=g.tgrelid
WHERE NOT g.tgisinternal AND t.relnamespace='public'::regnamespace
AND t.relname IN ('richieste_pop_bus','popbus_attivazione_richieste','pagamenti');
SELECT table_name,column_name,udt_name FROM information_schema.columns
WHERE table_schema='public' AND ((table_name='popbus_attivazione_richieste' AND column_name IN ('richiesta_id','attiva'))
 OR (table_name='pagamenti' AND column_name='stripe_payment_intent')
 OR (table_name='richieste_pop_bus' AND column_name IN ('stato_territoriale','territorio_snapshot'))
 OR (table_name='pixel_fermate' AND column_name IN ('posizione','livelli_catalogo')));
WITH candidati AS (
 SELECT f.id,n.id AS nodo,n.evento_id,f.verificata,e.data_inizio,
 CASE WHEN NOT n.attivo OR NOT f.attiva THEN 'inattiva'
 WHEN f.posizione IS NULL OR ST_IsEmpty(f.posizione::geometry) OR ST_SRID(f.posizione::geometry)<>4326
 OR (ST_X(f.posizione::geometry)=0 AND ST_Y(f.posizione::geometry)=0) THEN 'coordinate'
 WHEN f.google_place_id IS NOT NULL THEN 'google'
 WHEN f.nome ~* '^[[:space:]]*(\[TEST PIXEL\]|TEST PIXEL)' OR EXISTS(SELECT FROM public.pixel_fermate_test_metadata t WHERE t.fermata_id=f.id) THEN 'test'
 WHEN EXISTS(SELECT FROM public.pixel_fermate_fonti ff WHERE ff.fermata_id=f.id AND ff.stato_verifica='non_ammessa') THEN 'fonte esclusa'
 WHEN EXISTS(SELECT FROM public.pixel_fermate_tratte t WHERE t.fermata_id=f.id) THEN 'vincolo tratta'
 ELSE 'candidata' END AS esito
 FROM public.pixel_fermate f JOIN public.nodi_territoriali n ON n.id=f.nodo_territoriale_id
 LEFT JOIN public.eventi e ON e.id=n.evento_id
 WHERE (to_jsonb(f.livelli_catalogo)='["L1"]' OR (n.evento_id IS NOT NULL AND cardinality(f.livelli_catalogo)=0))
 AND (n.evento_id IS NULL OR (e.stato='approvato' AND e.data_inizio>now()))
)
SELECT evento_id IS NOT NULL AS evento,esito,verificata,count(*) AS punti,count(DISTINCT nodo) AS nodi,min(data_inizio) AS primo_evento
FROM candidati GROUP BY 1,2,3 ORDER BY 1,2,3;
ROLLBACK;
