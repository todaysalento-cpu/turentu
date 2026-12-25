# Wallet Extended – collaudo 25 dicembre 2026
## Perimetro
Backend di collaudo, disattivato in produzione. Non abilita pagamenti LIVE, non applica migrazioni automaticamente e non distribuisce l'app mobile.
- Riserva unica per Condivisa e Privata/Condivisa/PopBus A/R; recupero idempotente.
- Accettazione autista provvisoria e conferma atomica delle tratte.
- Formazione fisica PopBus A/R su due cicli non sovrapposti, esclusivamente Wallet TEST.
- Contabilizzazione per tratta dopo completamento, approvazione amministratore per annullamenti. Se l'andata è completata e il ritorno esclusivo non è iniziato, addebito solo dell'andata e rilascio del residuo.
- Non consente cancellazione automatica di una corsa contenente altre prenotazioni: necessaria riconciliazione/ricalcolo. Non cancella corse iniziate. Nessuna autorizzazione reale eseguita.

## Verifiche
38 test automatici (28 checkout/Wallet/bundle + 10 PopBus L2 V2), schema completo PostgreSQL 18/PostGIS locale ripristinato da schema anonimizzato: 133–139 tutte applicate. Ciclo di conferma e fine corsa con dati sintetici e guardia commerciale reale, routing sintetico:
- Privata A/R: 40 euro -> 20 incassati / 20 liberati.
- Condivisa A/R: 40 euro -> 19,13 incassati / 20,87 liberati.
- PopBus fisico A/R: 50 euro -> 20,25 incassati / 29,75 liberati. Due offerte persistite insieme; errore di assegnazione conducente ha annullato entrambe le conversioni; retry coerente.
- Tutte le riserve di queste tre prove risultano chiuse. Redis non collegato nel collaudo DB.
- App cliente/autista: sintassi TS/JS verificata; nuova build/OTA e verifica visuale autista ancora da effettuare.

## Gate rilascio
Il codice Wallet Extended e il bundle fisico richiedono NODE_ENV=test, chiave Stripe TEST e flag esplicite; l'app usa flag Expo TEST. Non modificare per aggirare il gate. Prima del LIVE: collaudo visuale cliente/autista/admin; cancellazione/ripartizione individuale in corse condivise con altri passeggeri e gestione delle offerte scadute; verifiche schema e backup prima di migrare; decisione controllata di apertura finanziaria.
