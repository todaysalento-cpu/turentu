\set ON_ERROR_STOP on
\ir audit-l1.sql
BEGIN TRANSACTION READ ONLY;
SELECT to_regclass('public.pixel_fermate_tratte') IS NOT NULL AS has_routes,
       to_regclass('public.catalogo_punti_operativi') IS NOT NULL AS has_points \gset
\if :has_routes
SELECT stato,ruolo,count(*) AS associazioni,count(DISTINCT fermata_id) AS fermate,
 count(DISTINCT (origine_nodo_id,destinazione_nodo_id)) AS direzioni
FROM public.pixel_fermate_tratte GROUP BY 1,2 ORDER BY 1,2;
\endif
\if :has_points
SELECT attivo,verificato,count(*) FROM public.catalogo_punti_operativi GROUP BY 1,2;
\endif
ROLLBACK;
