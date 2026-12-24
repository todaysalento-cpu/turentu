# Transfer Aeroporto e Flight Gateway V1
Il gateway voli OAG della release dedicata e stato integrato nel backend corrente. Nessuna modifica alle autorizzazioni commerciali, pagamenti, PIXEL o DB.

- GET /api/flights/airports, GET /api/flights/search, POST /api/flights/transfer-time.
- Aeroporti: BDS, BRI. Orario UTC e locale Europe/Rome; buffer arrivo 30 min, partenza 90 min + durata stradale. Inserimento manuale sempre disponibile.
- Configurazione Render: FLIGHT_GATEWAY_ENABLED=true, OAG_API_KEY (segreto gia esistente nella release Flight Gateway, non inserirlo nel repository), FLIGHT_SUPPORTED_AIRPORTS=BDS,BRI. Limiti di default 25/giorno, 800/mese, 2/sec, timeout 6000 ms. Redis necessario per ogni chiamata OAG. Nessun caching dei dati OAG.
- Se il provider e spento o la configurazione non valida, il gateway resta disabilitato senza impedire l'avvio di Viaggi ed Eventi.
- 14/14 test locali, provider e Redis simulati. Verifica pubblica San Cassiano - Aeroporto di Brindisi: 4 private e 2 PopBus, nessun pagamento.
- L'app contiene gia FlightSelector e Transfer Airport; pubblicare OTA separatamente. La ricerca manuale transfer usa l'API search esistente e conserva tutti i guard commerciali.
