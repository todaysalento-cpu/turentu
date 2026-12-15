BEGIN READ ONLY;
SELECT d.livello,d.origine,d.destinazione,d.attiva,count(v.ruolo) AS lati_compatibili,
 count(*) FILTER(WHERE v.verificata) AS verificati
FROM public.popbus_direttrici_livello d
LEFT JOIN public.popbus_lati_livello v USING(livello,origine,destinazione)
GROUP BY d.livello,d.origine,d.destinazione,d.attiva ORDER BY 1,2,3;
SELECT territorio_snapshot->>'livello' AS livello, stato_territoriale, count(*) AS richieste,
 count(*) FILTER (WHERE public.popbus_punti_operativi(r)) AS operative
FROM public.richieste_pop_bus r WHERE territorio_snapshot ? 'livello' GROUP BY 1,2;
SELECT n.id nodo, n.evento_id,e.data_inizio,e.data_fine
FROM public.nodi_territoriali n JOIN public.eventi e ON e.id=n.evento_id
WHERE n.attivo AND e.stato='approvato' AND e.data_inizio>now() ORDER BY e.data_inizio LIMIT 10;
ROLLBACK;
