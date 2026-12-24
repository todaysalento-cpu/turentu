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

## V1.1 – Bacino sovracomunale
- Con flag L2 dinamica attiva, richieste L2 non evento: ricerca in linea d'aria entro 15 km, accesso/uscita stradale entro 15 minuti per lato (prima 1,5 km e 12 min).
- Massimo 4 candidate vicine per lato; verifica stradale e limite 20% invariati; ordinamento per numero di punti di raccolta, tempo di accesso stradale, evidenza e distanza. Si provano fino a 8 combinazioni stradali per gruppo e si conservano fino a 3 alternative. Fallback indicativo esatto come V1.
- Le coppie già associate usano il medesimo bacino quando L2 dinamica è abilitata. L1/L3 ed eventi conservano i limiti precedenti.
- Test cumulativi `node --test services/search/popbus-l2-dynamic.test.mjs`: 10/10 PASS (inclusi 15 min esatti, oltre 15 min, fuori 15 km, ordinamento accessi e checkout simulato).
- Collaudo sui dati reali in sola lettura: San Cassiano–Brindisi centro, Maglie #464 → candidata Brindisi #535, accesso 13,65 min, uscita 4,83 min, deviazione 13,53%; San Cassiano–BDS, stessa coppia, accesso 13,65 min e uscita 3,41 min, deviazione 2,74%. Rilettura identica. Tutti punti ancora provvisori.
- Nessuna modifica DB, flag o pagamento; il deploy rimane separato.

## V1.2 - Unica raccolta L2 piu vicina
- Nessun limite fisso 15 km/15 minuti: bacino dinamico limitato dalla distanza diretta + 20% meno la tratta L2 minima. Si valutano fino a sei fermate geograficamente vicine per lato; ordine per accesso stradale. Una sola coppia compatibile, con priorita a due fermate, quindi a una, infine coordinate originali. Le associazioni esistenti competono con le candidate, senza perdere i controlli direzionali, territoriali, deviazione e consenso.
- 10/10 test cumulativi, inclusa alternativa oltre 15 min e 15 km. Verifica READ ONLY Cannole stazione - Maglie #464 - Brindisi #535: accesso 16,01 min, uscita 4,22 min, diretta 81,308 km, tratta 79,046 km; Morciano stazione - Tiggiano SP81 - Brindisi: accesso 8,57 min. Rilettura positiva. Punti provvisori; nessun dato, flag, migrazione o pagamento modificato.
