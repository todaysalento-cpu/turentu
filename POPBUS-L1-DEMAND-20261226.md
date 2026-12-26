# PopBus L1 - raccolta domanda (26/12/2026)

- Flag dedicato `POPBUS_L1_DYNAMIC_DEMAND=1` (default OFF); richiede già `POPBUS_LIVELLI_V3=1`, `POPBUS_PUNTI_PROVVISORI=1`, `POPBUS_PUGLIA_DOMANDA=1` e nessuna whitelist L1 manuale.
- Dopo la ricerca delle coppie reali, L1 (<40 km) può quotare la domanda sulle coordinate desiderate in Puglia, con nodi ISTAT anche inattivi come riferimenti, non fermate. Restano esclusi eventi, stessa coppia di nodi, direzioni escluse e richieste entro 6 ore.
- Preventivo server rivalidato al checkout; entrambe le fermate sono NULL, stato provvisorio. La preautorizzazione carta richiede consenso esplicito, non conferma la corsa. Wallet L1 non viene abilitato. Migrazioni non necessarie.
- Formazione bloccata dal guard esistente fino a fermate attive/verificate e coordinate esattamente corrispondenti: se il punto cambia, occorre nuova quotazione e autorizzazione. Alla scadenza si cancella la preautorizzazione. Nessuna promozione di punti o nodi candidati.
- Verifiche: 7 test L1 (incluso vero handler con Stripe simulato, rivalidazione, scadenza e guard); 41 regressione checkout/Wallet/L2. Catalogo produzione in sola lettura Tiggiano-Melpignano 33,516 km: nodi 6/326, due fermate NULL. Clone PostgreSQL: inserimento provvisorio e blocco formazione, rollback. Nessuna transazione reale.
