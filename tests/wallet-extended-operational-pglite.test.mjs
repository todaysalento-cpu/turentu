import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {postgis} from '@electric-sql/pglite-postgis';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {prepareExtendedWallet,extendedWalletStatus} from '../services/payments/wallet-checkout-extended.service.js';
import {adminCancelExtendedConfirmed,settleExtendedCheckoutTx,inspectExtendedPopbusAuthorizationTx,bindExtendedPopbusBookingTx,walletOperationalEnabled} from '../services/payments/wallet-extended-operational.service.js';
import {runTransactionWithRetry} from '../services/payments/transaction-retry.service.js';
import {getWalletBalance} from '../services/payments/wallet-balance.service.js';
import {acceptExtendedNccPending} from '../services/booking/wallet-extended-ncc-acceptance.service.js';
import {initializeWalletExtendedLiveReadiness,liveScopes,operationalMode} from '../services/payments/wallet-extended-mode.service.js';
import {transitionArGroup} from '../services/booking/ar-coordinator.service.js';
process.env.NODE_ENV='test';process.env.STRIPE_SECRET_KEY='sk_test_fake';process.env.WALLET_BOOKING_ENABLED='true';process.env.WALLET_EXTENDED_TEST_ENABLED='true';process.env.WALLET_EXTENDED_OPERATIONAL_TEST_ENABLED='true';

test('Wallet operational links and completed-ride capture (isolated synthetic PostgreSQL/PostGIS)',async t=>{
 const db=new PGlite({extensions:{postgis}});
 await db.exec(`CREATE EXTENSION postgis;
 CREATE TABLE utente(id integer PRIMARY KEY,eliminato_il timestamptz,ambiente_operativo text DEFAULT 'test',tipo text DEFAULT 'cliente');INSERT INTO utente(id) VALUES(1),(2),(3),(4);UPDATE utente SET tipo='admin' WHERE id=4;UPDATE utente SET ambiente_operativo='produzione' WHERE id=3;
 CREATE TABLE transazioni_wallet(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,utente_id integer REFERENCES utente(id),importo numeric,tipo text,riferimento_id text);INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit'),(2,100,'test_credit'),(3,100,'test_credit');
 CREATE TABLE veicolo(id bigint PRIMARY KEY,driver_id integer,posti_totali integer,coord geography);INSERT INTO veicolo VALUES(1,2,8,ST_SetSRID(ST_MakePoint(18.3,39.9),4326)),(2,2,8,ST_SetSRID(ST_MakePoint(17.9,40.6),4326));
 CREATE TABLE corse(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,veicolo_id bigint,tipo_corsa text,stato text,fermate_pianificate jsonb);
 CREATE TABLE pending(id serial PRIMARY KEY,veicolo_id bigint,cliente_id bigint,start_datetime timestamptz,posti_richiesti int,tipo_corsa text,prezzo numeric,distanza numeric,durata interval,expires_at timestamptz,origine geography,destinazione geography,stato text,payment_intent_id text UNIQUE,request_id uuid,origine_address text,destinazione_address text,corsa_id bigint,start_offset numeric,end_offset numeric,start_index_polyline int,end_index_polyline int,tratta_id bigint,prezzo_riempimento_concordato boolean,base_condivisa_riempimento numeric,percentuale_condivisa_riempimento numeric,ar_group_id uuid,ar_tratta text,ar_vincolata boolean NOT NULL DEFAULT false);
 CREATE TABLE richieste_pop_bus(id serial PRIMARY KEY,corsa_id bigint,evento_id bigint,cliente_id bigint,origine geography,destinazione geography,start_datetime timestamptz,posti_richiesti int,stato text,start_node_id bigint,end_node_id bigint,classe text,origine_address text,destinazione_address text,prezzo numeric,payment_intent_id text UNIQUE,request_id uuid,origine_nodo_territoriale_id bigint,destinazione_nodo_territoriale_id bigint,origine_fermata_id bigint,destinazione_fermata_id bigint,scadenza_conferma_ore int,conferma_entro timestamptz,prezzo_massimo_autorizzato numeric,origine_richiesta jsonb,ar_group_id uuid,ar_tratta text,ar_vincolata boolean NOT NULL DEFAULT false,stato_territoriale text,territorio_snapshot jsonb);
 CREATE TABLE prenotazioni(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,cliente_id bigint,corsa_id bigint REFERENCES corse(id),prezzo_totale numeric,ar_group_id uuid,ar_tratta text,posti_richiesti integer);
 CREATE TABLE pagamenti(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,prenotazione_id bigint REFERENCES prenotazioni(id),corsa_id bigint,importo numeric,stato text);
 ALTER TABLE corse ADD COLUMN start_datetime timestamptz, ADD COLUMN arrivo_datetime timestamptz, ADD COLUMN durata interval, ADD COLUMN posti_totali int, ADD COLUMN posti_disponibili int, ADD COLUMN posti_prenotati int, ADD COLUMN distanza numeric, ADD COLUMN origine geography, ADD COLUMN destinazione geography, ADD COLUMN origine_address text, ADD COLUMN destinazione_address text, ADD COLUMN percorso_polyline text, ADD COLUMN path_geohashes text[], ADD COLUMN km_avvicinamento numeric, ADD COLUMN km_riposizionamento numeric, ADD COLUMN created_at timestamptz, ADD COLUMN inizio_ciclo_operativo timestamptz, ADD COLUMN fine_ciclo_operativo timestamptz, ADD COLUMN origine_ciclo_operativo geography, ADD COLUMN destinazione_ciclo_operativo geography, ADD COLUMN fonte_estremi_operativi text, ADD COLUMN prezzo_fisso numeric, ADD COLUMN prenotazione_origine_id bigint, ADD COLUMN base_condivisa_riempimento numeric, ADD COLUMN percentuale_condivisa_riempimento numeric;
 ALTER TABLE prenotazioni ADD COLUMN posti_prenotati integer, ADD COLUMN start_index_polyline integer, ADD COLUMN end_index_polyline integer, ADD COLUMN start_offset numeric, ADD COLUMN end_offset numeric, ADD COLUMN km_utente numeric, ADD COLUMN lat_salita numeric, ADD COLUMN lon_salita numeric, ADD COLUMN lat_discesa numeric, ADD COLUMN lon_discesa numeric, ADD COLUMN tratta_id bigint, ADD COLUMN prezzo_riempimento_concordato boolean;
 CREATE TABLE corse_tratte(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,corsa_id bigint,direzione text,percorso_polyline text,distanza_km numeric,durata_secondi int,partenza_prevista timestamptz,arrivo_previsto timestamptz,stato_temporale text,prima_prenotazione_id bigint);
 CREATE TABLE disponibilita_veicolo(veicolo_id bigint,start timestamptz,fine timestamptz,giorni_esclusi jsonb,inattivita jsonb);INSERT INTO disponibilita_veicolo VALUES(1,'2026-01-01 00:01+01','2026-01-01 23:59+01','[]','[]'),(2,'2026-01-01 00:01+01','2026-01-01 23:59+01','[]','[]');
 CREATE TABLE chat_threads(corsa_id bigint,cliente_id bigint,driver_id bigint,updated_at timestamptz,UNIQUE(corsa_id,cliente_id,driver_id));
 CREATE TABLE tariffe(id int,veicolo_id bigint,tipo text,euro_km numeric);INSERT INTO tariffe VALUES(1,1,'standard',0.1),(2,2,'standard',0.1);
 UPDATE veicolo SET coord=ST_SetSRID(ST_MakePoint(18.25,39.85),4326);
 ALTER TABLE corse ADD COLUMN google_geo_scade_il timestamptz;
 CREATE TABLE popbus_attivazioni(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,stato text,veicolo_id bigint,autista_id bigint,piano jsonb,partenza timestamptz,arrivo timestamptz,expires_at timestamptz,corsa_id bigint,direttrice_id bigint,ricavo numeric,google_geo_scade_il timestamptz);
 CREATE TABLE offerte_autisti(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,attivazione_id bigint,autista_id bigint,stato text,expires_at timestamptz);
 CREATE TABLE popbus_ar_accettazioni(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,attivazione_id bigint UNIQUE,offerta_id bigint UNIQUE,veicolo_id bigint,stato text,expires_at timestamptz,scelta_conducente jsonb);
 CREATE TABLE direttrici_virtuali(id bigint,veicolo_id bigint,stato text,partenza_prevista timestamptz);
 CREATE TABLE segmenti(direttrice_id bigint,start_datetime timestamptz,tempo_stimato numeric);
 ALTER TABLE pagamenti ADD COLUMN stripe_payment_intent text, ADD COLUMN commissione numeric, ADD COLUMN guadagno_autista numeric, ADD COLUMN tipo_corsa text, ADD COLUMN updated_at timestamptz;
 CREATE TABLE assegnazioni_conducenti(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,corsa_id bigint,attivazione_id bigint,veicolo_id bigint,operatore_id bigint,conducente_id bigint,stato text,modalita text,aggiornata_il timestamptz);
 CREATE TABLE conducenti_operatori(operatore_id bigint,conducente_id bigint,stato text);
 CREATE TABLE popbus_attivazione_richieste(richiesta_id bigint,attiva boolean,attivazione_id bigint,indice_salita int,indice_discesa int);
 CREATE FUNCTION popbus_punti_operativi(r richieste_pop_bus) RETURNS boolean LANGUAGE sql AS $$ SELECT r.stato_territoriale='validato' $$;
 `);
 for(const name of ['001_ar_coordinamento','113_wallet_reservations','114_wallet_capture_integrity','115_wallet_global_spending_guard','116_ar_unified_payments','117_ar_operational_integrity','118_ar_quote_integrity','119_ar_payment_exclusivity','138_wallet_checkout_extended','139_wallet_extended_operational','140_wallet_extended_shared_cancellation','141_wallet_extended_environment']){
  try{await db.exec(readFileSync(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));}catch(e){console.log(JSON.stringify({name,position:e.position,internalPosition:e.internalPosition,detail:e.detail,where:e.where,code:e.code}));await db.close();throw Error(name+': '+e.message);}
 }
 const client={query:async(sql,params)=>{const x=await db.query(sql,params);return {...x,rows:x.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v!=null&&['importo_cents','catturato_cents','importo_autorizzato_cents','importo_autorizzabile_cents','importo_catturato_cents'].includes(k)?String(v):v]))),command:sql.trim().split(/\s/)[0],rowCount:x.rows.length||x.affectedRows||0}},release(){}};
 const pool={query:client.query,connect:async()=>client};
 const b=()=>getWalletBalance(client,1);
 const realSource=(path,names,deps)=>{const src=readFileSync(new URL('../'+path,import.meta.url),'utf8').replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'').replace(/\bexport\s+(?=(async\s+)?function|const\s)/g,'');return new Function(...Object.keys(deps),src+'\nreturn {'+names.join(',')+'};')(...Object.values(deps));};
 const {calcolaPicco}=realSource('utils/occupazione.util.js',['calcolaPicco'],{});
 const pricing=realSource('utils/maggiorazione-riempimento.js',['maggioraTotalePerRiempimento','piccoCondivisa'],{calcolaPicco});
 const model=realSource('utils/pricing.util.js',['ripartisciCondivisaModelloA'],{pool});
 const {inspectExtendedBookingQuoteTx}=await import('../services/payments/wallet-extended-operational.service.js');
 const commercial=async()=>({allowed:true});
 const bookingService=realSource('services/prenotazione/prenotazione.service.js',['prenotaCorsa'],{pool,lockCommercialVehicle:commercial,calcolaPicco,...pricing,...model,walletOperationalEnabled,inspectExtendedBookingQuoteTx,CacheManager:{corsa:{update(){}}}});
 const polyline=(await import('polyline')).default;
 const route=async(a,b)=>({polyline:polyline.encode([[a.lat,a.lon],[b.lat,b.lon]]),distanzaKm:10,durata:600});
 const core=realSource('services/corsa/corsa.service.js',['createCorsaFromPending','preparaCicloNccCondiviso'],{pool,lockCommercialVehicle:commercial,prenotazioneService:bookingService,getRouteGeometry:route,polyline,ngeohash:{encode:()=> 'synthetic'},CacheManager:{corsa:{update(){}}},upsertCorsa(){}});
 const deps={...core,...bookingService,lockCommercialVehicle:commercial,verificaSovrapposizioniVeicolo:async()=>({disponibile:true,nonVerificabili:[]}),verificaTrasferimentiVeicolo:async()=>({compatibile:true,nonVerificabili:[]}),assegnaConducente:async()=>{}};
 const noStripe=class{paymentIntents={retrieve(){throw Error('UNEXPECTED_STRIPE')},capture(){throw Error('UNEXPECTED_STRIPE')}}};
 const {toggleCorsa}=realSource('services/corsa/corse.service.js',['toggleCorsa'],{pool,Stripe:noStripe,lockCommercialVehicle:commercial,walletOperationalEnabled,inspectExtendedBookingQuoteTx,removeCorsa:async()=>{}});
 const make=(tipo,ar)=>({usaWallet:true,tipo,ar,tratte:(ar?[0,1]:[0]).map(i=>({ar_tratta:i?'ritorno':'andata',slot:{id:'synthetic-'+i,posti_richiesti:1,start_datetime:new Date(new Date().setUTCHours(10,0,0,0)+86400000+i*86400000).toISOString()},prezzo_cents:2000,massimo_cents:tipo==='popbus'?2500:2000}))});
 const input=(key,body,userId=1)=>({userId,key,body,quoteLegs:async({tratte})=>tratte,validateInTx:async(c,{quotes})=>quotes.map((l,i)=>({ar_tratta:l.ar_tratta,prezzo_cents:l.prezzo_cents,massimo_cents:l.massimo_cents,when:l.slot.start_datetime,quoteId:l.slot.id,count:1,pickup:{lat:39.9,lon:18.3},dropoff:{lat:40.6,lon:17.9},richiestaOrigine:{lat:39.9,lon:18.3},richiestaDestinazione:{lat:40.6,lon:17.9},veicoloId:i+1,corsaId:null,trattaId:null,startOffset:null,endOffset:null,startIndex:null,endIndex:null,distanzaKm:10,durataMinuti:10,baseCondivisa:18,percentualeCondivisa:50,deadline:new Date(Date.now()+3600000).toISOString(),deadlineHours:24,pixel:{livello_popbus:'L2',stato_territoriale:'provvisorio',origine_nodo_territoriale_id:1,destinazione_nodo_territoriale_id:2,origine_fermata_id:null,destinazione_fermata_id:null,fermate_catalogo:{livello:'L2',salita:{nome:'A'},discesa:{nome:'B'}}}}))});
 const close=key=>extendedWalletStatus(pool,{userId:1,key,cancel:true});
 const settle=id=>runTransactionWithRetry(pool,c=>settleExtendedCheckoutTx(c,id,1));
 const setupFixtureBookings=async(id,type,prices)=>{
  // Fixture proves the financial bridge against real persistent booking rows;
  // it does NOT replace the separate driver acceptance integration test.
  return runTransactionWithRetry(pool,async c=>{
   const w=(await c.query('SELECT * FROM wallet_checkout_extended WHERE id=$1',[id])).rows[0];const userId=Number(w.cliente_id);const legs=(await c.query('SELECT * FROM wallet_extended_legs WHERE checkout_id=$1 ORDER BY ar_tratta',[id])).rows;
   if(w.ar)await transitionArGroup(c,id,'in_attesa','pronto',userId);
   const rides=[];
   for(let i=0;i<legs.length;i++){
    const l=legs[i],price=prices[i],ride=(await c.query("INSERT INTO corse(veicolo_id,tipo_corsa,stato,start_datetime) VALUES($1,$2,'prenotabile',$3) RETURNING id",[i+1,type==='popbus'?'riempimento':type,w.tratte[i].when])).rows[0].id;
    const book=(await c.query('INSERT INTO prenotazioni(cliente_id,corsa_id,prezzo_totale,ar_group_id,ar_tratta,posti_richiesti) VALUES($5,$1,$2,$3,$4,1) RETURNING id',[ride,price,w.ar?id:null,w.ar?l.ar_tratta:null,userId])).rows[0].id;
    if(l.pending_id)await c.query("UPDATE pending SET stato='accettata',corsa_id=$2 WHERE id=$1",[l.pending_id,ride]);
    else{const r=(await c.query('SELECT * FROM richieste_pop_bus WHERE id=$1',[l.popbus_id])).rows[0];await inspectExtendedPopbusAuthorizationTx(c,r,price);await bindExtendedPopbusBookingTx(c,r,book,price);await c.query("UPDATE richieste_pop_bus SET stato='convertita',corsa_id=$2,stato_territoriale='validato' WHERE id=$1",[l.popbus_id,ride]);}
    if(l.pending_id)await c.query('UPDATE wallet_extended_legs SET booking_id=$2,operator_id=2,accepted_at=now() WHERE pending_id=$1',[l.pending_id,book]);rides.push(ride);
   }
   if(w.ar)await transitionArGroup(c,id,'pronto','confermato',userId);return rides;
  });
 };
 try{
 await t.test('reject non-test account',async()=>{await assert.rejects(prepareExtendedWallet(pool,input(randomUUID(),make('condivisa',false),3)),/SYNTHETIC_ACCOUNT_REQUIRED/)});
 await t.test('two requests materialized atomically and release cancels both',async()=>{const key=randomUUID(),r=await prepareExtendedWallet(pool,input(key,make('condivisa',true)));assert.equal(r.operativa,true);assert.equal(r.confermata,false);assert.equal(r.prenotazioni.length,2);assert.equal((await b()).reservedCents,4000);await assert.rejects(settle(r.checkoutId),/NOT_CONFIRMED/);await close(key);assert.equal((await b()).reservedCents,0);assert.equal((await client.query("SELECT count(*)::int AS n FROM pending WHERE ar_group_id=$1 AND stato='rifiutata'",[r.checkoutId])).rows[0].n,2);});

 await t.test('actual NCC acceptance service & real ride/booking creation: private and shared A/R',async()=>{
   for(const type of ['privata','condivisa']){
    const key=randomUUID(),r=await prepareExtendedWallet(pool,input(key,make(type,true)));
    const [a,z]=r.prenotazioni;
    await assert.rejects(acceptExtendedNccPending(pool,{pendingId:a.pendingId,operatorId:3},deps),/NOT_AUTHORIZED/);
    const first=await acceptExtendedNccPending(pool,{pendingId:a.pendingId,operatorId:2},deps);
    assert.equal(first.confermata,false);assert.equal((await client.query('SELECT count(*)::int AS n FROM prenotazioni WHERE ar_group_id=$1',[r.checkoutId])).rows[0].n,0);
    // An actual transaction creating the first ride must also roll back if second fails.
    let calls=0;
    await assert.rejects(acceptExtendedNccPending(pool,{pendingId:z.pendingId,operatorId:2},{...deps,createCorsaFromPending:async(...args)=>{if(++calls===2)throw Error('SECOND_LEG_TEST_FAILURE');return deps.createCorsaFromPending(...args);}}),/SECOND_LEG_TEST_FAILURE/);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM prenotazioni WHERE ar_group_id=$1',[r.checkoutId])).rows[0].n,0);
    const both=await acceptExtendedNccPending(pool,{pendingId:z.pendingId,operatorId:2},deps);assert.equal(both.confermata,true);assert.equal(both.prenotazioni.length,2);
    assert.equal((await acceptExtendedNccPending(pool,{pendingId:z.pendingId,operatorId:2},deps)).replay,true);
    await assert.rejects(toggleCorsa(both.prenotazioni[0].corsaId,'start',3),/non autorizzato|assegnazione assente/);assert.equal((await toggleCorsa(both.prenotazioni[0].corsaId,'start',2)).stato,'in_corso');assert.equal((await toggleCorsa(both.prenotazioni[0].corsaId,'end',2)).stato,'completata');assert.equal((await settle(r.checkoutId)).waiting,true);
    assert.equal((await toggleCorsa(both.prenotazioni[1].corsaId,'start',2)).stato,'in_corso');assert.equal((await toggleCorsa(both.prenotazioni[1].corsaId,'end',2)).stato,'completata');const captured=await settle(r.checkoutId);assert.equal(captured.captured,true);assert.equal((await b()).reservedCents,0);
    await client.query("INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit')");
   }
 });

 await t.test('actual existing shared ride: one-way and A/R with segment seats and repricing',async()=>{
   for(const ar of [false,true]){
    const body=make('condivisa',ar),existing=[];
    for(const [i,l] of body.tratte.entries()){
      const vehicle={id:i+1,posti_totali:8,lat_base:39.85,lon_base:18.25};
      const ride=await runTransactionWithRetry(pool,async c=>{
       const v=await core.createCorsaFromPending({id:900+i,veicolo_id:i+1,cliente_id:2,start_datetime:l.slot.start_datetime,durata_minuti:10,origine_lat:39.9,origine_lon:18.3,destinazione_lat:40.6,destinazione_lon:17.9,posti_richiesti:1,tipo_corsa:'condivisa',base_condivisa_riempimento:18,percentuale_condivisa_riempimento:50},vehicle,c);
       await c.query("INSERT INTO pagamenti(prenotazione_id,corsa_id,importo,stato) VALUES($1,$2,25,'autorizzazione')",[v.prenotazioneCreataId,v.id]);return v;});
      const t=(await client.query("SELECT id FROM corse_tratte WHERE corsa_id=$1 AND direzione='andata'",[ride.id])).rows[0];existing.push({corsaId:Number(ride.id),trattaId:Number(t.id)});
    }
    const key=randomUUID(),i=input(key,body),original=i.validateInTx;i.validateInTx=async(...args)=>(await original(...args)).map((q,i)=>({...q,...existing[i],startOffset:0,endOffset:10000,startIndex:0,endIndex:1}));
    const r=await prepareExtendedWallet(pool,i);const pending=r.prenotazioni;
    if(ar){const first=await acceptExtendedNccPending(pool,{pendingId:pending[0].pendingId,operatorId:2},deps);assert.equal(first.confermata,false);}
    const accepted=await acceptExtendedNccPending(pool,{pendingId:pending.at(-1).pendingId,operatorId:2},deps);assert.equal(accepted.confermata,true);
    for(let i=0;i<existing.length;i++){
      assert.equal(Number(accepted.prenotazioni[i].corsaId),existing[i].corsaId);
      const c=(await client.query('SELECT posti_prenotati,posti_disponibili FROM corse WHERE id=$1',[existing[i].corsaId])).rows[0];assert.equal(c.posti_prenotati,2);assert.equal(c.posti_disponibili,6);
      await client.query("UPDATE corse SET stato='completata' WHERE id=$1",[existing[i].corsaId]);
    }
    const final=await settle(r.checkoutId);assert.equal(final.captured,true);assert.ok(final.totalCents<2000*existing.length);assert.equal((await b()).reservedCents,0);
   }
 });

 await t.test('unconfirmed PopBus A/R cancellation dissolves both offers, preserves unrelated passenger request',async()=>{
   const key=randomUUID(),r=await prepareExtendedWallet(pool,input(key,make('popbus',true)));const before=await b();const acts=[];
   const unrelated=(await client.query("INSERT INTO richieste_pop_bus(cliente_id,stato,stato_territoriale,payment_intent_id,request_id) VALUES(2,'in_lavorazione','validato','pi_other_synthetic',$1) RETURNING id",[randomUUID()])).rows[0].id;
   for(const [i,l] of r.prenotazioni.entries()){
    const a=Number((await client.query("INSERT INTO popbus_attivazioni(stato,veicolo_id,autista_id,expires_at) VALUES('in_attesa_autista',$1,2,now()+interval '20 minutes') RETURNING id",[i+1])).rows[0].id);acts.push(a);
    const o=(await client.query("INSERT INTO offerte_autisti(attivazione_id,autista_id,stato,expires_at) VALUES($1,2,'inviata',now()+interval '20 minutes') RETURNING id",[a])).rows[0].id;
    await client.query("INSERT INTO popbus_ar_accettazioni(attivazione_id,offerta_id,veicolo_id,stato,expires_at) VALUES($1,$2,$3,'provvisoria',now()+interval '20 minutes')",[a,o,i+1]);
    await client.query("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=$1",[l.richiestaId]);await client.query('INSERT INTO popbus_attivazione_richieste VALUES($1,true,$2,0,1)',[l.richiestaId,a]);
   }
   await client.query('INSERT INTO popbus_attivazione_richieste VALUES($1,true,$2,0,1)',[unrelated,acts[0]]);
   const x=await close(key);assert.equal(x.stato,'credito_rilasciato');assert.equal((await b()).balanceCents,before.balanceCents);assert.equal((await b()).reservedCents,0);assert.equal((await client.query('SELECT stato FROM richieste_pop_bus WHERE id=$1',[unrelated])).rows[0].stato,'in_attesa');assert.equal((await client.query("SELECT count(*)::int AS n FROM popbus_attivazioni WHERE id=ANY($1::bigint[]) AND stato='scaduta'",[acts])).rows[0].n,2);assert.equal((await client.query("SELECT count(*)::int AS n FROM popbus_ar_accettazioni WHERE attivazione_id=ANY($1::bigint[]) AND stato='rilasciata'",[acts])).rows[0].n,2);assert.equal((await close(key)).stato,'credito_rilasciato');
 });

 await t.test('actual PopBus A/R provisional acceptance and atomic conversion with two synthetic formed offers',async()=>{
   process.env.POPBUS_CONDUCENTI_ENABLED='true';
   const {preflightTransazionaleAR}=await import('../services/popbus/v2/popbus-ar-transaction-preflight.service.js');
   const {verificaIdentitaOfferteAR}=await import('../services/popbus/v2/popbus-ar-fase5e-identity-guard.js');
   const {verificaTurnoVeicolo}=await import('../services/popbus/v2/popbus-vehicle-availability.js');
   const {fingerprintRichiesta}=await import('../services/popbus/v2/request-fingerprint.js');
   const {isExtendedWalletReference}=await import('../services/payments/wallet-extended-operational.service.js');
   const turf=await import('@turf/turf');
   const safeStripe=class{paymentIntents={retrieve(){throw Error('UNEXPECTED_STRIPE')},capture(){throw Error('UNEXPECTED_STRIPE')}}};
   const accept=realSource('services/popbus/v2/acceptance.js',['finalizzaAttivazioniAR','accettaAttivazione'],{preflightTransazionaleAR,verificaIdentitaOfferteAR,verificaTurnoVeicolo,fingerprintRichiesta,lockCommercialVehicle:commercial,sameStops:async()=>true,assertConfirmationOpen:r=>assert.ok(Date.parse(r.conferma_entro)>Date.now()),isPopbusWalletHold:()=>false,isExtendedWalletReference,inspectExtendedPopbusAuthorizationTx,bindExtendedPopbusBookingTx,Stripe:safeStripe,polyline,turf,assegnaConducente:async(c,a)=>c.query("INSERT INTO assegnazioni_conducenti(attivazione_id,veicolo_id,operatore_id,conducente_id,stato,modalita) VALUES($1,$2,$3,$4,'assegnata',$5)",[a.attivazioneId,a.veicoloId,a.operatoreId,a.conducenteId,a.modalita])});
   const provisional=realSource('services/popbus/v2/popbus-ar-acceptance.service.js',['registraAccettazioneProvvisoriaPopbus'],{lockCommercialVehicle:commercial});
   const key=randomUUID(),r=await prepareExtendedWallet(pool,input(key,make('popbus',true)));
   const offers=[];
   for(const [i,l] of r.prenotazioni.entries()){
    const requestId=l.richiestaId,req=(await client.query('SELECT * FROM richieste_pop_bus WHERE id=$1',[requestId])).rows[0];
    const dep=Date.parse(req.start_datetime),arr=dep+3600000,points=[{id:1,lat:39.9,lon:18.3,nome_nodo:'A'},{id:2,lat:40.6,lon:17.9,nome_nodo:'B'}];
    const plan={coordinates:points,nodes:[1,2],busyStart:new Date(dep-60000).toISOString(),busyEnd:new Date(arr+60000).toISOString(),approach:{metres:0},returnTrip:{metres:0},legs:[{seconds:3600,metres:80000,polyline:polyline.encode(points.map(p=>[p.lat,p.lon]))}],evaluation:{departure:dep,arrival:arr,peak:1,times:[0,3600000],requests:[{id:requestId,start:0,end:1}]},requestSnapshot:[{id:requestId,fingerprint:fingerprintRichiesta(req)}],prezziRiempimento:{[requestId]:23}};
    const a=await client.query("INSERT INTO popbus_attivazioni(stato,veicolo_id,autista_id,piano,partenza,arrivo,expires_at,ricavo) VALUES('in_attesa_autista',$1,2,$2,$3,$4,now()+interval '20 minutes',23) RETURNING id",[i+1,plan,new Date(dep),new Date(arr)]);
    const aid=Number(a.rows[0].id);const offer=await client.query("INSERT INTO offerte_autisti(attivazione_id,autista_id,stato,expires_at) VALUES($1,2,'inviata',now()+interval '20 minutes') RETURNING id",[aid]);offers.push({attivazioneId:aid,offertaId:Number(offer.rows[0].id),operatoreId:2,sceltaConducente:{modalita:'titolare'}});
    await client.query("UPDATE richieste_pop_bus SET stato='in_lavorazione',stato_territoriale='validato' WHERE id=$1",[requestId]);
    await client.query("INSERT INTO popbus_attivazione_richieste VALUES($1,true,$2,0,1)",[requestId,aid]);
   }
   await assert.rejects(runTransactionWithRetry(pool,c=>provisional.registraAccettazioneProvvisoriaPopbus(c,{...offers[0],operatoreId:3})),/non autorizzato/);
   await runTransactionWithRetry(pool,c=>provisional.registraAccettazioneProvvisoriaPopbus(c,offers[0]));
   await assert.rejects(accept.finalizzaAttivazioniAR(pool,offers[0].attivazioneId),/non pronte/);
   assert.equal((await client.query('SELECT count(*)::int AS n FROM prenotazioni WHERE ar_group_id=$1',[r.checkoutId])).rows[0].n,0);
   await runTransactionWithRetry(pool,c=>provisional.registraAccettazioneProvvisoriaPopbus(c,offers[1]));
   const final=await accept.finalizzaAttivazioniAR(pool,offers[0].attivazioneId);
   assert.equal(final.stato,'confermato');assert.equal(final.corse.length,2);
   assert.equal((await extendedWalletStatus(pool,{userId:1,key})).confermata,true);
   assert.equal((await toggleCorsa(final.corse[0].corsa.id,'start',2)).stato,'in_corso');assert.equal((await toggleCorsa(final.corse[0].corsa.id,'end',2)).stato,'completata');assert.equal((await settle(r.checkoutId)).waiting,true);
   assert.equal((await toggleCorsa(final.corse[1].corsa.id,'start',2)).stato,'in_corso');assert.equal((await toggleCorsa(final.corse[1].corsa.id,'end',2)).stato,'completata');const captured=await settle(r.checkoutId);assert.equal(captured.totalCents,4600);assert.equal(captured.releasedCents,400);assert.equal((await b()).reservedCents,0);delete process.env.POPBUS_CONDUCENTI_ENABLED;
 });

 await t.test('single passenger cancellation preserves other fares and records Turentu compensation only when shared mission completes',async()=>{
   const key=randomUUID(),r=await prepareExtendedWallet(pool,input(key,make('condivisa',false)));const [ride]=await setupFixtureBookings(r.checkoutId,'condivisa',[17]);const other=(await client.query('INSERT INTO prenotazioni(cliente_id,corsa_id,prezzo_totale,posti_richiesti) VALUES(2,$1,12,1) RETURNING id',[ride])).rows[0].id;
   const before=await b();const result=await adminCancelExtendedConfirmed(pool,{checkoutId:r.checkoutId,adminId:4,reason:'Annullamento individuale TEST'});
   assert.equal(result.stato,'credito_rilasciato');assert.equal(result.compensazionePotenzialeCents,1445);assert.deepEqual(result.corseAnnullate,[]);assert.deepEqual(result.corseMantenute,[Number(ride)]);assert.equal((await b()).balanceCents,before.balanceCents);assert.equal((await b()).reservedCents,0);
   assert.equal((await client.query('SELECT stato FROM corse WHERE id=$1',[ride])).rows[0].stato,'prenotabile');assert.equal((await client.query('SELECT wallet_extended_annullata FROM prenotazioni WHERE corsa_id=$1 AND cliente_id=1',[ride])).rows[0].wallet_extended_annullata,true);assert.equal((await client.query('SELECT wallet_extended_annullata FROM prenotazioni WHERE id=$1',[other])).rows[0].wallet_extended_annullata,false);assert.equal(Number((await client.query('SELECT prezzo_totale FROM prenotazioni WHERE id=$1',[other])).rows[0].prezzo_totale),12);
   assert.equal(Number((await client.query('SELECT dovuto_cents FROM wallet_extended_compensazioni WHERE checkout_id=$1',[r.checkoutId])).rows[0].dovuto_cents),0);
   await assert.rejects(client.query('UPDATE prenotazioni SET prezzo_totale=13 WHERE id=$1',[other]),/FARE_FROZEN/);await assert.rejects(client.query('INSERT INTO prenotazioni(cliente_id,corsa_id,prezzo_totale,posti_richiesti) VALUES(3,$1,1,1)',[ride]),/FARE_FROZEN/);
   await client.query("UPDATE corse SET stato='completata' WHERE id=$1",[ride]);const liability=(await client.query('SELECT stato_compensazione,dovuto_cents FROM wallet_extended_compensazioni WHERE checkout_id=$1',[r.checkoutId])).rows[0];assert.equal(liability.stato_compensazione,'dovuta');assert.equal(Number(liability.dovuto_cents),1445);
   assert.equal((await adminCancelExtendedConfirmed(pool,{checkoutId:r.checkoutId,adminId:4,reason:'Verifica idempotenza TEST'})).replay,true);assert.equal((await b()).balanceCents,before.balanceCents);
 });

 await t.test('confirmed whole checkout cancellation: admin identity, both rides before start, replay, full release',async()=>{
   const r=await prepareExtendedWallet(pool,input(randomUUID(),make('privata',true)));
   const rides=await setupFixtureBookings(r.checkoutId,'privata',[20,20]);
   const balance=(await b()).balanceCents;
   await assert.rejects(adminCancelExtendedConfirmed(pool,{checkoutId:r.checkoutId,adminId:2,reason:'Prova non autorizzata'}),/ADMIN_REQUIRED/);
   assert.equal((await b()).reservedCents,4000);
   const canceled=await adminCancelExtendedConfirmed(pool,{checkoutId:r.checkoutId,adminId:4,reason:'Annullamento amministrativo TEST'});
   assert.equal(canceled.stato,'credito_rilasciato');assert.equal((await b()).reservedCents,0);assert.equal((await b()).balanceCents,balance);
   assert.equal((await client.query("SELECT count(*)::int AS n FROM corse WHERE id=ANY($1::bigint[]) AND stato='annullata'",[rides])).rows[0].n,2);
   assert.equal((await adminCancelExtendedConfirmed(pool,{checkoutId:r.checkoutId,adminId:4,reason:'Ripetizione TEST'})).replay,true);
   const receipt=await extendedWalletStatus(pool,{userId:1,key:r.idempotencyKey});assert.equal(receipt.confermata,false);assert.equal(receipt.stato,'credito_rilasciato');
   await assert.rejects(settle(r.checkoutId),/RESERVATION_CLOSED/);
 });

 await t.test('completed outbound plus canceled future return: only actual outbound price, exactly-once capture and compensation',async()=>{
   for(const [type,prices] of [['privata',[20,20]],['condivisa',[17,19]],['popbus',[21,23]]]){
    const r=await prepareExtendedWallet(pool,input(randomUUID(),make(type,true)));const rides=await setupFixtureBookings(r.checkoutId,type,prices);const before=(await b()).balanceCents;
    if(type==='popbus'){
      const legs=(await client.query('SELECT * FROM wallet_extended_legs WHERE checkout_id=$1 ORDER BY ar_tratta',[r.checkoutId])).rows;
      for(let i=0;i<legs.length;i++){
       const ar=(await client.query("INSERT INTO popbus_attivazioni(stato,veicolo_id,autista_id,corsa_id) VALUES('confermata',$1,2,$2) RETURNING id",[i+1,rides[i]])).rows[0].id;
       await client.query("INSERT INTO popbus_attivazione_richieste VALUES($1,true,$2,0,1)",[legs[i].popbus_id,ar]);
       await client.query("INSERT INTO offerte_autisti(attivazione_id,autista_id,stato) VALUES($1,2,'accettata')",[ar]);
      }
    }
    await client.query("UPDATE corse SET stato='completata' WHERE id=$1",[rides[0]]);
    assert.equal((await settle(r.checkoutId)).waiting,true);
    const canceled=await adminCancelExtendedConfirmed(pool,{checkoutId:r.checkoutId,adminId:4,reason:'Ritorno annullato TEST'});
    const charge=prices[0]*100,cap=type==='popbus'?5000:4000;
    assert.equal(canceled.stato,'parziale_contabilizzato');assert.equal(canceled.addebitoCents,charge);assert.equal(canceled.rilasciatoCents,cap-charge);
    assert.equal((await b()).reservedCents,0);assert.equal((await b()).balanceCents,before-charge);
    const repeat=await adminCancelExtendedConfirmed(pool,{checkoutId:r.checkoutId,adminId:4,reason:'Riprova TEST'});
    assert.equal(repeat.replay,true);assert.equal(repeat.addebitoCents,charge);assert.equal((await b()).balanceCents,before-charge);
    assert.equal((await settle(r.checkoutId)).replay,true);
    const account=await client.query('SELECT * FROM wallet_extended_contabilita WHERE checkout_id=$1',[r.checkoutId]);
    assert.equal(account.rowCount,1);assert.equal(account.rows[0].ar_tratta,'andata');assert.equal(Number(account.rows[0].importo_cents),charge);assert.equal(Number(account.rows[0].commissione_cents)+Number(account.rows[0].autista_cents),charge);
    const receipt=await extendedWalletStatus(pool,{userId:1,key:r.idempotencyKey});assert.equal(receipt.stato,'parziale_contabilizzato');assert.equal(receipt.confermata,false);assert.equal(receipt.creditoRiservato,false);assert.deepEqual(receipt.tratteAnnullate,['ritorno']);
    await client.query("INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit')");
   }
 });
 for(const [type,ar,prices] of [['privata',true,[20,20]],['condivisa',true,[17,18]],['popbus',true,[21,23]],['condivisa',false,[17]]]){
 await t.test(type+' '+(ar?'AR':'single')+' waits for completed legs, captures exact cost and releases remaining cents',async()=>{
   await client.query("INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit')");
   const key=randomUUID(),before=(await b()).balanceCents,r=await prepareExtendedWallet(pool,input(key,make(type,ar)));
   const rides=await setupFixtureBookings(r.checkoutId,type,prices);
   const status=await extendedWalletStatus(pool,{userId:1,key});assert.equal(status.confermata,true);
   await assert.rejects(close(key),/CONFIRMED_ADMIN_ONLY/);
   assert.equal((await settle(r.checkoutId)).waiting,true);
   await client.query("UPDATE corse SET stato='completata' WHERE id=$1",[rides[0]]);
   if(ar){assert.equal((await settle(r.checkoutId)).waiting,true);assert.equal((await b()).balanceCents,before);await client.query("UPDATE corse SET stato='completata' WHERE id=$1",[rides[1]]);}
   const captured=await settle(r.checkoutId),sum=prices.reduce((n,x)=>n+x*100,0);
   assert.equal(captured.totalCents,sum);assert.equal((await b()).balanceCents,before-sum);assert.equal((await b()).reservedCents,0);assert.equal((await settle(r.checkoutId)).replay,true);
   assert.equal(captured.legs.reduce((n,x)=>n+x.commission+x.driver,0),sum);const accounting=await client.query('SELECT importo_cents,commissione_cents,autista_cents,operatore_id FROM wallet_extended_contabilita WHERE checkout_id=$1',[r.checkoutId]);assert.equal(accounting.rowCount,prices.length);assert.equal(accounting.rows.reduce((n,x)=>n+Number(x.importo_cents),0),sum);assert.ok(accounting.rows.every(x=>Number(x.operatore_id)===2&&Number(x.importo_cents)===Number(x.commissione_cents)+Number(x.autista_cents)));
 });
 }
 await t.test('isolated LIVE-mode checkout: explicit readiness, scope switches, no TEST account, settlement survives checkout switch-off',async()=>{
   const keys=['NODE_ENV','STRIPE_SECRET_KEY','WALLET_EXTENDED_LIVE_PROCESSING_ENABLED','WALLET_EXTENDED_LIVE_CHECKOUT_ENABLED','WALLET_EXTENDED_LIVE_PRIVATE_AR_ENABLED','WALLET_EXTENDED_LIVE_SHARED_ENABLED','WALLET_EXTENDED_LIVE_POPBUS_AR_ENABLED','POPBUS_BOOKING_ENABLED','POPBUS_WALLET_ENABLED','POPBUS_ADMIN_CANCELLATION_ENABLED','POPBUS_AR_FINALIZATION_ENABLED'];
   const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
   try{
    process.env.NODE_ENV='production';process.env.STRIPE_SECRET_KEY='sk_live_FAKE_ISOLATED_NO_EXTERNAL';for(const k of keys.slice(2))process.env[k]='true';
    assert.equal(operationalMode(),null);assert.equal((await initializeWalletExtendedLiveReadiness(pool)).ready,true);assert.equal(operationalMode(),'LIVE');assert.deepEqual(liveScopes(),{privateAR:true,sharedSingle:true,sharedAR:true,popbusAR:true});
    await client.query("INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(3,250,'synthetic_live_credit')");
    await assert.rejects(prepareExtendedWallet(pool,input(randomUUID(),make('privata',true),1)),/COMMERCIAL_ACCOUNT_REQUIRED/);
    process.env.WALLET_EXTENDED_LIVE_SHARED_ENABLED='false';await assert.rejects(prepareExtendedWallet(pool,input(randomUUID(),make('condivisa',true),3)),/SCOPE_DISABLED/);process.env.WALLET_EXTENDED_LIVE_SHARED_ENABLED='true';
    for(const [type,ar] of [['privata',true],['condivisa',false],['condivisa',true],['popbus',true]]){
     const key=randomUUID(),r=await prepareExtendedWallet(pool,input(key,make(type,ar),3));assert.equal(r.operativa,true);assert.equal(r.confermata,false);assert.equal((await client.query('SELECT ambiente_checkout FROM wallet_checkout_extended WHERE id=$1',[r.checkoutId])).rows[0].ambiente_checkout,'LIVE');
     await assert.rejects(client.query("UPDATE wallet_checkout_extended SET ambiente_checkout='TEST' WHERE id=$1",[r.checkoutId]),/ENVIRONMENT_IMMUTABLE|IDENTITY_IMMUTABLE/);
     let rides;if(type==='popbus'){rides=await setupFixtureBookings(r.checkoutId,type,[21,23]);}
     else{if(ar)assert.equal((await acceptExtendedNccPending(pool,{pendingId:r.prenotazioni[0].pendingId,operatorId:2},deps)).confermata,false);const final=await acceptExtendedNccPending(pool,{pendingId:r.prenotazioni.at(-1).pendingId,operatorId:2},deps);assert.equal(final.confermata,true);rides=final.prenotazioni.map(p=>p.corsaId);}
     process.env.WALLET_EXTENDED_LIVE_CHECKOUT_ENABLED='false';assert.equal(operationalMode(),'LIVE');assert.equal(liveScopes().privateAR,false);
     for(const id of rides){if(type==='popbus')await client.query("UPDATE corse SET stato='completata' WHERE id=$1",[id]);else{await toggleCorsa(id,'start',2);await toggleCorsa(id,'end',2);}}
     const done=await runTransactionWithRetry(pool,c=>settleExtendedCheckoutTx(c,r.checkoutId,3));assert.equal(done.captured,true);assert.equal((await getWalletBalance(client,3)).reservedCents,0);assert.equal((await client.query('SELECT * FROM wallet_extended_contabilita_live WHERE checkout_id=$1',[r.checkoutId])).rowCount,ar?2:1);
     process.env.WALLET_EXTENDED_LIVE_CHECKOUT_ENABLED='true';
    }
    assert.equal((await client.query("SELECT count(*)::int AS count FROM wallet_extended_contabilita_live a JOIN wallet_checkout_extended w ON w.id=a.checkout_id WHERE w.ambiente_checkout<>'LIVE'")).rows[0].count,0);
   }finally{for(const k of keys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}
 });
 }finally{await db.close();}
});
