# Wallet LIVE V2 - rilascio protetto (26/12/2026)

- Estende Wallet a Condivisa solo andata/A-R, Privata A-R e PopBus L2 A-R, separando ambiente TEST/LIVE anche in contabilità.
- Cancellazione individuale amministratore: prezzi degli altri invariati; Turentu copre la quota operatore mancante solo se la corsa è effettuata. Corsa condivisa congelata per evitare ricalcolo e nuove prenotazioni. A/R: addebita soltanto le tratte effettuate, libera residuo.
- Migrazioni 140/141 richieste e verifica readiness a startup. Tutte le nuove feature flag LIVE sono OFF di default. Non abilita carta Condivisa A/R.
- Test: 41/41 suite Wallet/checkout/PopBus L2, modalità LIVE simulata, migrazioni su schema PostgreSQL anonimizzato, conferma e fine corsa Privata/Condivisa su clone locale. Nessuna transazione reale. La formazione fisica PopBus A/R in modalità LIVE richiede verifica end-to-end prima della relativa apertura.
- Distribuire backend e OTA compatibile prima dell'apertura di nuove riserve. Per interrompere nuove riserve spegnere WALLET_EXTENDED_LIVE_CHECKOUT_ENABLED lasciando attivo WALLET_EXTENDED_LIVE_PROCESSING_ENABLED per esaurire quelle in corso.
