# PopBus L2 dinamica – collaudo
Base: 1a490082 (release/production-guard-v1).
Feature flag: POPBUS_L2_DYNAMIC_DEMAND=1. Richiede POPBUS_LIVELLI_V3=1, POPBUS_PUNTI_PROVVISORI=1, POPBUS_PUGLIA_DOMANDA=1, senza whitelist POPBUS_L1_PAIRS. Default spento.

- Richiesta L2 (40–150 km), futuro oltre 6 ore, entrambi gli indirizzi in Puglia. L1/L3 ed eventi mantengono le regole esistenti.
- Si mantengono le coppie direzionali già autorizzate se compatibili. Altrimenti la ricerca esamina fermate L2 esistenti entro 1500 m (anche candidate in collaudo), senza richiedere direttrici predefinite, mai una fermata esplicitamente esclusa. Le candidate vengono sempre visualizzate come punti da confermare.
- Validazione stradale: accessi <=12 min per lato, tratta L2 e totale <=120% del percorso diretto; preferenza per due fermate, poi un punto e l'indirizzo, infine domanda sulle coordinate originali. Se manca qualunque fermata utile si conserva la distanza diretta realmente calcolata; i nodi ISTAT (anche inattivi) sono solo riferimenti della domanda. Nessun nodo o fermata attivato o creato.
- La richiesta richiede sempre due nodi distinti e un percorso reale disponibile. Se gli input cadono nello stesso nodo, se mancano nodi territoriali o se il servizio/veicoli non sono abilitati, i blocchi preesistenti restano invariati.
- I parametri originari della ricerca sono inclusi nella chiave della quotazione e nello snapshot. Prima di preautorizzare il server ricalcola il preventivo e rilegge i punti; consenso esplicito, carta con capture_method=manual. La richiesta resta provvisoria, gli ID operativi sono NULL, il worker e i trigger bloccano attivazione e incasso.
- Per conversione effettiva restano necessari due punti verificati e associazione operativa esatta. Lo spostamento dei punti richiede nuova quotazione/consenso. Scadenza conforme al flusso esistente.
- Non sono state modificate migrazioni, configurazione Render, produzione, carte o richieste reali.

## Test
`node --test services/search/popbus-l2-dynamic.test.mjs`: 7/7 PASS, SQL PostGIS in memoria, checkout reale con Stripe simulato, blocco incasso/attivazione, scadenza, ripetizione, nodi inattivi.
`node tests/l1-isolated.mjs`: il primo controllo L1 passa; harness storico si ferma sul parser import multilinea della booking route preesistente (non modificata). Non dichiarare l'intera regressione L1 verificata.
Collaudo sui dati reali in transazione READ ONLY e routing API Turentu:
- Tiggiano–Aeroporto BDS: 106,834 km diretti; due opzioni L2 provvisorie, SP81 #421 o #437 verso #535 (candidata presso aeroporto); 104,809/104,988 km di tratta, rilettura esatta positiva.
- Ceglie Messapica–Gallipoli: 123,168 km diretti; opzione mista, partenza richiesta + candidata #517; 122,352 km di tratta, rilettura positiva.
- Nessun deploy fatto. Prima del rilascio, verificare regressioni e fare prova nell'app contro API di collaudo (nessuna carta reale).
