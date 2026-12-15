BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';
SELECT to_regclass('public.pixel_fermate_tratte') AS associazioni,
       to_regclass('public.catalogo_punti_operativi') AS punti_operativi;
SELECT COALESCE(to_jsonb(f)->>'livelli_catalogo','assente') AS livelli,
       f.attiva,f.verificata,n.attivo AS nodo_attivo,count(*) AS totale
FROM public.pixel_fermate f LEFT JOIN public.nodi_territoriali n ON n.id=f.nodo_territoriale_id
GROUP BY 1,2,3,4 ORDER BY 1,2,3,4;
SELECT f.id,f.nome,f.nodo_territoriale_id,n.evento_id,e.data_inizio,e.data_fine,
       to_jsonb(f)->'livelli_catalogo' AS livelli
FROM public.pixel_fermate f JOIN public.nodi_territoriali n ON n.id=f.nodo_territoriale_id
LEFT JOIN public.eventi e ON e.id=n.evento_id
WHERE f.attiva AND f.verificata AND n.attivo AND f.google_place_id IS NULL
 AND (n.evento_id IS NULL OR (e.stato='approvato' AND e.data_inizio>now()))
 AND (to_jsonb(f)->'livelli_catalogo'='["L1"]'::jsonb OR
       (n.evento_id IS NOT NULL AND COALESCE(to_jsonb(f)->>'livelli_catalogo','[]')='[]'))
 AND f.posizione IS NOT NULL AND NOT ST_IsEmpty(f.posizione::geometry)
 AND ST_X(f.posizione::geometry) BETWEEN -180 AND 180 AND ST_Y(f.posizione::geometry) BETWEEN -90 AND 90
 AND (ST_X(f.posizione::geometry)<>0 OR ST_Y(f.posizione::geometry)<>0)
 AND f.nome !~* '^[[:space:]]*(\[TEST PIXEL\]|TEST PIXEL)'
 AND NOT EXISTS(SELECT FROM public.pixel_fermate_test_metadata t WHERE t.fermata_id=f.id)
 AND NOT EXISTS(SELECT FROM public.pixel_fermate_fonti ff WHERE ff.fermata_id=f.id AND ff.stato_verifica='non_ammessa')
ORDER BY e.data_inizio NULLS LAST,f.id;
ROLLBACK;
