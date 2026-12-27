import {verificaDomanda} from './domanda.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolveConfirmationDeadline } from '../popbus/v2/confirmation-deadline.js';
import { verificaTerritorio,expirePopbusWalletHolds,sameStops } from '../popbus/v2/territorio.js';
import { isPopbusWalletHold,inspectPopbusHoldAuthorizationTx,bindPopbusHoldPaymentTx,inspectPopbusHoldAtEndTx,capturePopbusHoldAtEndTx } from '../payments/popbus-wallet-settlement.service.js';
import { fingerprintRichiesta } from '../popbus/v2/request-fingerprint.js';
import { verificaTurnoVeicolo } from '../popbus/v2/popbus-vehicle-availability.js';
import { assertConfirmationOpen } from '../popbus/v2/confirmation-deadline.js';
import polyline from 'polyline';
import * as turf from '@turf/turf';
import { PGlite } from '@electric-sql/pglite';
import { postgis } from '@electric-sql/pglite-postgis';
import { cercaLivelli } from './popbus-livelli.js';
import { cercaL2Dinamico, rileggiL2Dinamico } from './popbus-l2-dynamic.service.js';
import { validatePixelStops } from '../pixel/pixel.validation.service.js';
import { isL2WalletQuote,popbusWalletReady } from '../payments/popbus-wallet-rollout.js';
import { claimPopbusWalletAttemptTx,completePopbusWalletAttemptTx,inspectPopbusWalletAttempt,closePopbusWalletAttemptTx } from '../payments/popbus-wallet-attempt.service.js';
import { popbusHoldReference } from '../payments/popbus-wallet-hold.service.js';
import { getWalletBalance,lockWalletUser } from '../payments/wallet-balance.service.js';
import { validateBookingIdempotencyKey } from '../payments/booking-idempotency.service.js';

Object.assign(process.env,{POPBUS_L2_DYNAMIC_DEMAND:'1',POPBUS_LIVELLI_V3:'1',
  POPBUS_PUNTI_PROVVISORI:'1',POPBUS_PUGLIA_DOMANDA:'1',POPBUS_L1_PAIRS:''});
const start={lat:39.9051765,lon:18.3644653};
const finish={lat:40.65622464,lon:17.93573101};
const pick={lat:39.89623665,lon:18.36470584};
const drop={lat:40.650,lon:17.935};
const eq=(a,b)=>a.lat===b.lat&&a.lon===b.lon;
const route=async(a,b)=>{
  if(eq(a,b))return {distanzaKm:0,durataMs:0};
  const km=Math.abs(a.lat-b.lat)>0.3 ? 100 : 1;
  return {distanzaKm:km,durataMs:km*60000};
};
const db=new PGlite({extensions:{postgis}});
await db.exec(`
CREATE EXTENSION postgis;
CREATE TABLE nodi_territoriali(id bigint primary key,nome text,attivo boolean,evento_id bigint,posizione geography,codice_istat_comune text);
CREATE TABLE pixel_fermate(id bigint primary key,nodo_territoriale_id bigint,nome text,posizione geography,
 attiva boolean,verificata boolean,livelli_catalogo text[],google_place_id text);
CREATE TABLE pixel_fermate_test_metadata(fermata_id bigint);
CREATE TABLE pixel_fermate_fonti(fermata_id bigint,stato_verifica text);
CREATE TABLE pixel_fermate_tratte(fermata_id bigint,stato text,livello text,origine_nodo_id bigint,destinazione_nodo_id bigint);
CREATE TABLE popbus_lati_livello(livello text,origine bigint,destinazione bigint,
 ruolo text,evento_id bigint, nome text,lat float8,lon float8,fermata_id bigint,
 verificata boolean,punto geography);
INSERT INTO nodi_territoriali VALUES
(6,'Tiggiano',true,null,ST_Point(${start.lon},${start.lat},4326),'075086'),
(3,'Brindisi',true,null,ST_Point(17.9418724,40.6327732,4326),'074001');
INSERT INTO pixel_fermate VALUES
(421,6,'SP81',ST_Point(${pick.lon},${pick.lat},4326),false,false,'{L2}',null),
(535,3,'Candidata aeroporto',ST_Point(${drop.lon},${drop.lat},4326),false,false,'{L2}',null),
(21,3,'Parcheggio L3',ST_Point(${finish.lon},${finish.lat},4326),true,true,'{L3}',null);
`);
const params={pool:db,origine:start,destinazione:finish,distanzaKm:100,durataMs:6000000,
  partenza:new Date(Date.now()+24*3600000),route};
const quote = pair=>({id:'virtual_pop_catalogo_test_standard',tipo:'pop-bus',livello_popbus:'L2',
  origine_nodo_territoriale_id:pair.salita.nodo_territoriale_id,
  destinazione_nodo_territoriale_id:pair.discesa.nodo_territoriale_id,
  fermate_pixel_popbus:{salita:pair.salita,discesa:pair.discesa,richiesta:pair.richiesta,l2_dinamica:true}});
test('ricerca L2: due candidate senza associazione, restano provvisorie',async()=>{
  const results=await cercaLivelli(params);
  assert.equal(results.length,1);
  const [p]=results;
  assert.equal(p.salita.fermata_id,'421');assert.equal(p.discesa.fermata_id,'535');
  assert.equal(p.stato_territoriale,'provvisorio'); assert.equal(p.salita.verificata,false);
  const q=quote(p);
  assert.deepEqual((await rileggiL2Dinamico(db,q)).salita,p.salita);
  const checked=await validatePixelStops(db,q,q);
  assert.equal(checked.stato_territoriale,'provvisorio');
  assert.equal(checked.origine_fermata_id,null);assert.equal(checked.destinazione_fermata_id,null);
  assert.equal(checked.fermate_catalogo.salita.fermata_id,'421');
  assert.deepEqual(checked.fermate_catalogo.richiesta,{origine:start,destinazione:finish});
  const mutated=structuredClone(q);mutated.fermate_pixel_popbus.salita.lat+=0.0001;
  await assert.rejects(validatePixelStops(db,mutated,mutated),/Punti cambiati/);
});
test('bacino L2: Maglie oltre 15 minuti e alternativa oltre 15 km',async()=>{
  const maglie={lat:start.lat+0.075,lon:start.lon};
  const tooFar={lat:start.lat+0.16,lon:start.lon};
  await db.exec(`
    INSERT INTO pixel_fermate_fonti VALUES(421,'non_ammessa');
    INSERT INTO pixel_fermate VALUES
     (700,6,'Maglie L2 test',ST_Point(${maglie.lon},${maglie.lat},4326),false,false,'{L2}',null),
     (701,6,'Oltre raggio L2',ST_Point(${tooFar.lon},${tooFar.lat},4326),false,false,'{L2}',null);
  `);
  const simulate=ms=>async(a,b)=>{
    if(eq(a,start)&&eq(b,maglie))return {distanzaKm:10.3,durataMs:ms};
    if(eq(a,start)&&eq(b,tooFar))return {distanzaKm:18,durataMs:25*60000};
    return route(a,b);
  };
  try{
    const [p]=await cercaLivelli({...params,route:simulate(14*60000)});
    assert.equal(p.salita.fermata_id,'700');assert.equal(p.discesa.fermata_id,'535');
    assert.equal(p.accesso_salita_minuti,14);
    assert.ok(await rileggiL2Dinamico(db,quote(p)));
    const [atLimit]=await cercaLivelli({...params,route:simulate(15*60000)});
    assert.equal(atLimit.salita.fermata_id,'700');
    const [late]=await cercaLivelli({...params,route:simulate(15*60000+1)});
    assert.equal(late.salita.fermata_id,'700');assert.equal(late.discesa.fermata_id,'535');
    assert.ok(late.accesso_salita_minuti>15);
    await db.exec("INSERT INTO pixel_fermate_fonti VALUES(700,'non_ammessa')");
    const [far]=await cercaLivelli({...params,route:simulate(15*60000+1)});
    assert.equal(far.salita.fermata_id,'701');assert.ok(await rileggiL2Dinamico(db,quote(far)));
    await db.exec('DELETE FROM pixel_fermate_fonti WHERE fermata_id=700');
    // Una coppia L2 associata ha lo stesso bacino maggiorato.
    await db.exec(`
      INSERT INTO popbus_lati_livello VALUES
        ('L2',6,3,'origine',null,'Maglie',${maglie.lat},${maglie.lon},700,true,ST_Point(${maglie.lon},${maglie.lat},4326)),
        ('L2',6,3,'destinazione',null,'Brindisi',${drop.lat},${drop.lon},535,true,ST_Point(${drop.lon},${drop.lat},4326));
    `);
    const [associated]=await cercaLivelli({...params,route:simulate(14*60000)});
    assert.equal(associated.salita.fermata_id,'700');assert.equal(associated.l2_dinamica,undefined);
    const [over]=await cercaLivelli({...params,route:simulate(15*60000+1)});
    assert.equal(over.salita.fermata_id,'700');
    // Fuori dal nuovo perimetro (flag spenta), la stessa coppia non e' inclusa.
    process.env.POPBUS_PUGLIA_DOMANDA='0';
    assert.deepEqual(await cercaLivelli({...params,route:simulate(14*60000)}),[]);
  }finally{
    process.env.POPBUS_PUGLIA_DOMANDA='1';
    await db.exec('DELETE FROM popbus_lati_livello; DELETE FROM pixel_fermate_fonti WHERE fermata_id=421; DELETE FROM pixel_fermate WHERE id IN (700,701)');
  }
});
test('L2: scelta ordinata per tempo di accesso stradale',async()=>{
  const slower=pick, faster={lat:start.lat+0.045,lon:start.lon};
  await db.exec(`INSERT INTO pixel_fermate VALUES(702,6,'Raccolta piu rapida',ST_Point(${faster.lon},${faster.lat},4326),false,false,'{L2}',null)`);
  const simulate=async(a,b)=>{
    if(eq(a,start)&&eq(b,slower))return {distanzaKm:3,durataMs:13*60000};
    if(eq(a,start)&&eq(b,faster))return {distanzaKm:5,durataMs:8*60000};
    return route(a,b);
  };
  try{
    const p=await cercaLivelli({...params,route:simulate});
    assert.equal(p[0].salita.fermata_id,'702');assert.equal(p[0].accesso_salita_minuti,8);
    assert.equal(p.length,1);
  }finally{await db.exec('DELETE FROM pixel_fermate WHERE id=702');}
});
test('esclusione direzionale: non propone la fermata esclusa, conserva la domanda',async()=>{
  await db.exec("INSERT INTO pixel_fermate_tratte VALUES(421,'esclusa','L2',6,3)");
  const [p]=await cercaLivelli(params);
  assert.equal(p.salita.fermata_id,null);assert.equal(p.discesa.fermata_id,'535');
  assert.equal(p.salita.lat,start.lat);
  const [back]=await cercaLivelli({...params,origine:finish,destinazione:start});
  assert.equal(back.salita.fermata_id,'535');assert.equal(back.discesa.fermata_id,'421');
  await db.exec('DELETE FROM pixel_fermate_tratte');
});
test('assenza fermate: indirizzi esatti, anche aeroporto oltre 1.5 km dal centro',async()=>{
  await db.exec("INSERT INTO pixel_fermate_fonti VALUES(421,'non_ammessa'),(535,'non_ammessa')");
  const [p]=await cercaLivelli(params);
  assert.equal(p.salita.fermata_id,null);assert.equal(p.discesa.fermata_id,null);
  assert.equal(p.discesa.lon,finish.lon);assert.equal(p.discesa.lat,finish.lat);
  assert.equal(p.discesa.riferimento_nodo,true);
  const q=quote(p);
  const checked=await validatePixelStops(db,q,q);
  assert.equal(checked.stato_territoriale,'provvisorio');assert.equal(checked.origine_fermata_id,null);
  assert.equal(checked.fermate_catalogo.discesa.lat,finish.lat);
  await db.exec('DELETE FROM pixel_fermate_fonti');
});
test('coppie impossibili: fallback sulle coordinate senza deviazione inventata',async()=>{
  const impossible=async(a,b)=> eq(a,start)&&eq(b,finish) ? {distanzaKm:100,durataMs:6000000} : null;
  const [p]=await cercaLivelli({...params,route:impossible});
  assert.equal(p.salita.fermata_id,null);assert.equal(p.discesa.fermata_id,null);
  assert.equal(p.distanza_tratta_km,100);
});
test('limiti L1 e L3 e richieste evento non vengono ampliati',async()=>{
  for(const [km,event] of [[20,null],[170,null],[100,117]]){
    const queries=[];
    const fake={query:async(sql,values)=>{
      queries.push(values);
      return {rows:[{livello:km<40?'L1':km>150?'L3':'L2',
        origine:'6',destinazione:'3',origine_nome:'Tiggiano',destinazione_nome:'Brindisi',
        origine_lat:start.lat,origine_lon:start.lon,origine_id:'421',origine_ok:true,
        destinazione_lat:finish.lat,destinazione_lon:finish.lon,destinazione_id:'535',destinazione_ok:true}]};
    }};
    const [p]=await cercaLivelli({...params,pool:fake,distanzaKm:km,eventoId:event,
      route:async()=>({distanzaKm:km,durataMs:km*60000})});
    assert.ok(p);assert.equal(queries[0][7],1500);
  }
});
test('non estende finestra temporale, eventi, territorio o livelli',async()=>{
  for(const delta of [{partenza:new Date(Date.now()+2*3600000)},{distanzaKm:20},
    {eventoId:123},{destinazione:{lat:45.46,lon:9.19}}])
      assert.deepEqual(await cercaL2Dinamico({...params,...delta}),[]);
  process.env.POPBUS_L2_DYNAMIC_DEMAND='0';
  assert.deepEqual(await cercaL2Dinamico(params),[]);
  process.env.POPBUS_L2_DYNAMIC_DEMAND='1';
});
test('checkout reale simulato: preautorizzazione manuale e blocchi DB con e senza fermate',async()=>{
  // Migrations reali in un database in memoria. Nessuna connessione a Stripe o Render.
  await db.exec(`
    DROP TABLE popbus_lati_livello;
    ALTER TABLE pixel_fermate ADD UNIQUE(id,nodo_territoriale_id);
    ALTER TABLE pixel_fermate_tratte ADD COLUMN ruolo text;
    CREATE TABLE richieste_pop_bus(id serial,corsa_id bigint,evento_id bigint,cliente_id int,
      origine geography,destinazione geography,start_datetime timestamptz,posti_richiesti int,
      stato text,start_node_id bigint,end_node_id bigint,classe text,origine_address text,
      destinazione_address text,prezzo numeric,payment_intent_id text,request_id uuid,
      origine_nodo_territoriale_id bigint,destinazione_nodo_territoriale_id bigint,
      origine_fermata_id bigint,destinazione_fermata_id bigint,scadenza_conferma_ore int,
      conferma_entro timestamptz,prezzo_massimo_autorizzato numeric,origine_richiesta jsonb,
      ar_group_id uuid,ar_vincolata boolean NOT NULL DEFAULT false);
    CREATE TABLE pagamenti(stripe_payment_intent text);
    CREATE TABLE popbus_attivazione_richieste(richiesta_id bigint,attiva boolean);
    CREATE TABLE ar_gruppi(id uuid,cliente_id int,stato text,expires_at timestamptz,popbus_checkout jsonb);
  `);
  for(const name of ['065_popbus_territorio.sql','066_popbus_verifica_corrente.sql','068_popbus_livelli.sql'])
    await db.exec(readFileSync(new URL('../../migrations/'+name,import.meta.url),'utf8'));
  const handler={};const intents=new Map(), cancelled=[];
  const stripe={paymentIntents:{
    create:async payload=>{
      assert.equal(payload.capture_method,'manual');
      const id='sim-'+(intents.size+1);
      const pi={...payload,id,status:'requires_capture',amount_capturable:payload.amount,client_secret:'simulated'};
      intents.set(id,pi);return pi;
    },
    retrieve:async id=>intents.get(id),
    cancel:async id=>{cancelled.push(id);const pi=intents.get(id);pi.status='canceled';return pi;}
  }};
  const client={query:async(sql,values)=>{
    const x=await db.query(sql,values);
    if(sql==='COMMIT')return {...x,command:'COMMIT'};
    return {...x,rows:x.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v!=null&&["importo_cents","catturato_cents"].includes(k)?String(v):v]))),rowCount:x.rows.length||x.affectedRows||0};
  },release(){}};
  const pool={connect:async()=>client,query:client.query};
  const id='virtual_pop_catalogo_1234567890abcdef_standard';
  async function search(r) {
    if(!r.livelli_v3||!r.punti_da_confermare)return [];
    const [p]=await cercaLivelli({...params,origine:r.coord,destinazione:r.coordDest,partenza:r.start_datetime});
    if(!p)return [];
    return [{...quote(p),id,prezzo:12,...(mockCeiling!=null?{prezzo_massimo_popbus:mockCeiling}:{}),classe:'STANDARD',fermate_catalogo_prenotabili:true,punti_da_confermare:true,
      origine:r.coord,destinazione:r.coordDest,posti_richiesti:r.posti_richiesti,
      start_datetime:r.start_datetime,is_pool:true,veicoli_pool_ids:[1]}];
  }
  const noop=()=>{};
  const router={get:(path,...f)=>handler[String(path)]=f.at(-1),post:(path,...f)=>handler[String(path)]=f.at(-1)};
  let mockWalletReady=false,mockCeiling;
  const mocks={verificaDomanda,popbusWalletReady:()=>mockWalletReady,isL2WalletQuote,claimPopbusWalletAttemptTx,completePopbusWalletAttemptTx,inspectPopbusWalletAttempt,closePopbusWalletAttemptTx,popbusHoldReference,getWalletBalance,lockWalletUser,validateBookingIdempotencyKey,express:{Router:()=>router},Stripe:class{paymentIntents=stripe.paymentIntents},
    pool,uuidv4:randomUUID,cercaSlotUltra:search,catalogoBookingEnabled:()=>true,isCatalogoSlot:()=>true,
    isPopbusSlot:slot=>slot?.tipo==='pop-bus'||String(slot?.id).startsWith('virtual_pop_'),
    validatePixelStops,resolveConfirmationDeadline,authMiddleware:noop,requireLaunch:()=>noop,
    assertLaunchEnabled:noop,assertCommercialBooking:async()=>[[1]],lockCommercialAccountTx:noop,
    notifyUser:noop,driverRequestCopy:noop,clientRequestCreatedCopy:()=>({}),upsertPrenotazione:noop,
    process:{env:{STRIPE_SECRET_KEY:'sk_test_fake'}},
    console:{log:noop,warn:noop,error:(...args)=>{if(args.at(-1)?.message)console.error(args.at(-1).message)}}};
  const source=readFileSync(new URL('../../routes/booking.routes.js',import.meta.url),'utf8')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'')
    .replace('export default router;','');
  new Function(...Object.keys(mocks),source)(...Object.values(mocks));
  async function send(body,key=null){
    const res={code:200,set(){return this;},status(c){this.code=c;return this;},json(x){this.data=x;}};
    await handler['/payment-intent']({body,user:{id:1},get:()=>key},res);return res;
  }
  function body(hours){return {prezzo:12,livelli_v3:true,punti_da_confermare:true,
    scadenza_conferma_ore:6,slots:[{id,origine:start,destinazione:finish,
      start_datetime:new Date(Date.now()+hours*3600000).toISOString(),posti_richiesti:1}]};}
  const a=body(25);
  assert.notEqual((await send({...a,punti_da_confermare:false})).code,200);
  assert.equal(intents.size,0);
  const x=await send(a);assert.equal(x.code,200,JSON.stringify(x.data));
  assert.equal(x.data.confermata,false);assert.equal(x.data.stato_territoriale,'provvisorio');
  assert.equal((await send(a)).code,409);assert.equal(intents.size,1);
  await db.exec("INSERT INTO pixel_fermate_fonti VALUES(421,'non_ammessa'),(535,'non_ammessa')");
  await db.exec('UPDATE nodi_territoriali SET attivo=false WHERE id=3');
  const y=await send(body(26));assert.equal(y.code,200,JSON.stringify(y.data));assert.equal(intents.size,2);
  const rows=(await db.query('SELECT r.*,public.popbus_punti_operativi(r) ok FROM richieste_pop_bus r ORDER BY id')).rows;
  assert.equal(rows.length,2);
  for(const r of rows){
    assert.equal(r.stato,'in_attesa');assert.equal(r.stato_territoriale,'provvisorio');
    assert.equal(r.origine_fermata_id,null);assert.equal(r.destinazione_fermata_id,null);assert.equal(r.ok,false);
    assert.deepEqual(r.territorio_snapshot.richiesta,{origine:start,destinazione:finish});
    assert.equal(await verificaTerritorio(pool,stripe,r.id),'in_attesa');
    await assert.rejects(db.query('INSERT INTO pagamenti VALUES($1)',[r.payment_intent_id]),/NON_VALIDATO|NON_OPERATIVI/);
    await assert.rejects(db.query('INSERT INTO popbus_attivazione_richieste VALUES($1,true)',[r.id]),/NON_VALIDATO|NON_OPERATIVI/);
  }
  assert.equal(rows[1].territorio_snapshot.salita.fermata_id,null);
  assert.equal(rows[1].territorio_snapshot.discesa.lat,finish.lat);
  await db.query("UPDATE richieste_pop_bus SET conferma_entro=now()-interval '1 minute' WHERE id=$1",[rows[1].id]);
  assert.equal(await verificaTerritorio(pool,stripe,rows[1].id),'scaduto');assert.deepEqual(cancelled,[rows[1].payment_intent_id]);
  await db.exec('DELETE FROM pixel_fermate_fonti; UPDATE nodi_territoriali SET attivo=true WHERE id=3');

  // Wallet request integration uses actual handler, PostGIS and real reserve/attempt
  // services; only readiness is overridden inside this isolated test harness.
  assert.equal(popbusWalletReady(),false);
  const walletBody={...body(29),usaWallet:true,wallet_popbus_max:12};
  const key=randomUUID();
  assert.equal((await send(walletBody,key)).code,409);
  assert.equal(intents.size,2);
  await db.exec(`
      ALTER TABLE richieste_pop_bus ADD PRIMARY KEY(id);
      CREATE TABLE utente(id integer PRIMARY KEY,eliminato_il timestamptz);
      INSERT INTO utente VALUES(1,null);
      CREATE TABLE transazioni_wallet(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,utente_id integer REFERENCES utente(id),importo numeric,tipo text,riferimento_id text);
      INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit');
    `);
  for(const name of ['113_wallet_reservations','114_wallet_capture_integrity','115_wallet_global_spending_guard','130_booking_idempotency','131_booking_attempt_cancellation'])
    await db.exec(readFileSync(new URL('../../migrations/'+name+'.sql',import.meta.url),'utf8'));
  await db.exec('ALTER TABLE wallet_riserve ADD CONSTRAINT wallet_riserve_binding_unique UNIQUE(id,utente_id,servizio,riferimento_id,importo_cents)');
  for(const name of ['133_popbus_wallet_hold','134_popbus_wallet_attempt','136_popbus_wallet_cancel_queue'])
    await db.exec(readFileSync(new URL('../../migrations/'+name+'.sql',import.meta.url),'utf8'));
  mockWalletReady=true;
  const w=await send(walletBody,key);
  assert.equal(w.code,200,JSON.stringify(w.data));assert.equal(w.data.creditoRiservato,true);assert.equal(w.data.pagatoConWallet,false);
  assert.equal(w.data.clientSecret,null);assert.equal(w.data.confermata,false);assert.equal(w.data.stato_territoriale,'provvisorio');
  assert.equal(intents.size,2);
  const balance=await getWalletBalance(client,1);assert.equal(balance.balanceCents,10000);assert.equal(balance.availableCents,8800);
  const replay=await send(walletBody,key);assert.equal(replay.code,200,JSON.stringify(replay.data));assert.equal(replay.data.idempotentReplay,true);
  assert.equal(replay.data.requestId,w.data.requestId);assert.equal(intents.size,2);
  assert.equal((await send({...walletBody,posti_richiesti:2},key)).code,409);
  const walletRows=(await db.query("SELECT * FROM richieste_pop_bus WHERE payment_intent_id LIKE 'popbus_hold:%'")).rows;
  assert.equal(walletRows.length,1);assert.equal(walletRows[0].origine_fermata_id,null);assert.equal(walletRows[0].stato_territoriale,'provvisorio');
  assert.equal(Number((await db.query('SELECT count(*) n FROM transazioni_wallet WHERE importo<0')).rows[0].n),0);
  const walletRow=walletRows[0];
  assert.equal(await verificaTerritorio(pool,stripe,walletRow.id),'in_attesa');
  const ws=walletRow.territorio_snapshot;
  await db.query('UPDATE pixel_fermate SET attiva=true,verificata=true WHERE id=ANY($1::bigint[])',[[ws.salita.fermata_id,ws.discesa.fermata_id]]);
  await db.query(`INSERT INTO popbus_direttrici_livello(livello,origine,destinazione,salita,discesa,fermata_salita,fermata_discesa,attiva)
    SELECT 'L2',r.origine_nodo_territoriale_id,r.destinazione_nodo_territoriale_id,r.origine,r.destinazione,$2,$3,true
    FROM richieste_pop_bus r WHERE id=$1`,[walletRow.id,ws.salita.fermata_id,ws.discesa.fermata_id]);
  assert.equal(await verificaTerritorio(pool,stripe,walletRow.id),'validato');
  assert.equal((await db.query('SELECT public.popbus_punti_operativi(r) AS ok FROM richieste_pop_bus r WHERE id=$1',[walletRow.id])).rows[0].ok,true);
  assert.equal(intents.size,2);assert.equal((await getWalletBalance(client,1)).balanceCents,10000);
  const checkStatus={code:200,set(){return this;},status(c){this.code=c;return this;},json(x){this.data=x;}};
  await handler['/payment-status/:idempotencyKey']({params:{idempotencyKey:key},user:{id:1}},checkStatus);
  assert.equal(checkStatus.code,200);assert.equal(checkStatus.data.stato,'credito_riservato');
  assert.equal(checkStatus.data.pagatoConWallet,false);
  const cancelResponse={code:200,set(){return this;},status(c){this.code=c;return this;},json(x){this.data=x;}};
  await handler['/payment-attempt/:idempotencyKey/cancel']({params:{idempotencyKey:key},user:{id:1}},cancelResponse);
  assert.equal(cancelResponse.code,200,JSON.stringify(cancelResponse.data));assert.equal(cancelResponse.data.stato,'credito_rilasciato');
  assert.equal((await getWalletBalance(client,1)).availableCents,10000);
  assert.equal(intents.size,2);
  // Actual single-plan operator acceptance and ride-end handler in the same PostGIS fixture.
  // Commercial permission fixture and driver assignment persistence are simulated;
  // the real offer ownership/turn/conflict/fingerprint/territory checks execute SQL.
  await db.exec(`
    ALTER TABLE pagamenti ADD COLUMN id serial PRIMARY KEY,ADD COLUMN prenotazione_id integer,ADD COLUMN corsa_id integer,
      ADD COLUMN importo numeric,ADD COLUMN stato text,ADD COLUMN tipo_corsa text,ADD COLUMN currency text DEFAULT 'eur',
      ADD COLUMN commissione numeric DEFAULT 0,ADD COLUMN guadagno_autista numeric DEFAULT 0,ADD COLUMN updated_at timestamptz;
    CREATE TABLE corse(id serial PRIMARY KEY,veicolo_id integer,start_datetime timestamptz,arrivo_datetime timestamptz,
      durata interval,tipo_corsa text,stato text,posti_totali integer,posti_disponibili integer,posti_prenotati integer,
      origine geography,destinazione geography,origine_address text,destinazione_address text,distanza numeric,percorso_polyline text,
      fermate_pianificate jsonb,km_avvicinamento numeric,km_riposizionamento numeric,google_geo_scade_il timestamptz,
      prezzo_fisso numeric,prenotazione_origine_id integer);
    CREATE TABLE prenotazioni(id serial PRIMARY KEY,corsa_id integer REFERENCES corse(id),cliente_id integer,
      posti_richiesti integer,posti_prenotati integer,prezzo_totale numeric,start_index_polyline integer,end_index_polyline integer,
      start_offset numeric,end_offset numeric,km_utente numeric,lat_salita numeric,lon_salita numeric,lat_discesa numeric,lon_discesa numeric,
      ar_group_id uuid,ar_tratta text,prezzo_riempimento_concordato boolean);
    CREATE TABLE veicolo(id integer PRIMARY KEY,driver_id integer,posti_totali integer);
    INSERT INTO veicolo VALUES(1,8,7);
    CREATE TABLE disponibilita_veicolo(veicolo_id integer,start timestamptz,fine timestamptz,giorni_esclusi text[],inattivita jsonb);
    CREATE TABLE offerte_autisti(id integer PRIMARY KEY,attivazione_id integer,autista_id integer,stato text,expires_at timestamptz);
    CREATE TABLE popbus_attivazioni(id integer PRIMARY KEY,corsa_id integer,stato text,veicolo_id integer,autista_id integer,
      piano jsonb,partenza timestamptz,arrivo timestamptz,pixel_opportunita_id bigint,direttrice_id bigint,google_geo_scade_il timestamptz);
    ALTER TABLE popbus_attivazione_richieste ADD COLUMN attivazione_id integer,ADD COLUMN indice_salita integer,ADD COLUMN indice_discesa integer;
    CREATE TABLE popbus_ar_accettazioni(id integer,offerta_id integer,stato text);
    CREATE TABLE direttrici_virtuali(id bigint,partenza_prevista timestamptz,veicolo_id integer,stato text);
    CREATE TABLE segmenti(direttrice_id bigint,start_datetime timestamptz,tempo_stimato numeric);
    CREATE TABLE assegnazioni_conducenti(id serial PRIMARY KEY,stato text,conducente_id int,operatore_id int,veicolo_id int,corsa_id int,attivazione_id int,modalita text,aggiornata_il timestamptz);
    CREATE TABLE conducenti_operatori(operatore_id integer,conducente_id integer,stato text);
  `);
  await db.exec(readFileSync(new URL('../../migrations/135_popbus_wallet_settlement.sql',import.meta.url),'utf8'));
  mockCeiling=17;
  const invalidWallet=await send({...body(31),usaWallet:true,prezzo_massimo_popbus:17,wallet_popbus_max:16},randomUUID());assert.equal(invalidWallet.code,409);
  const paidKey=randomUUID(),good=await send({...body(31),usaWallet:true,prezzo_massimo_popbus:17,wallet_popbus_max:17},paidKey);
  assert.equal(good.code,200,JSON.stringify(good.data));assert.equal(good.data.importoAutorizzato,17);assert.equal((await getWalletBalance(client,1)).availableCents,8300);
  const paidId=good.data.pending[0].id;
  assert.equal(await verificaTerritorio(pool,stripe,paidId),'validato');
  const current=(await db.query('SELECT * FROM richieste_pop_bus WHERE id=$1',[paidId])).rows[0];
  const dep=new Date(current.start_datetime).getTime(),arr=dep+3600000;
  const ss=current.territorio_snapshot.salita,dd=current.territorio_snapshot.discesa;
  const points=[{id:Number(ss.fermata_id),lat:ss.lat,lon:ss.lon,nome_nodo:ss.nome},{id:Number(dd.fermata_id),lat:dd.lat,lon:dd.lon,nome_nodo:dd.nome}];
  const physicalTest=process.env.TURENTU_TEST_PHYSICAL_WALLET==='1';
  if(physicalTest){
    const modules=['popbus-physical-cycle-plan-v2','popbus-p0-c8-adapter','popbus-cycle-persistence','popbus-stop-mission-adapter.service','popbus-stop-temporal.service','popbus-stop-quality.service','popbus-physical-stop-lock','popbus-physical-operational-preflight','cycle-pricing','popbus-canary-scope'];
    const writerDeps=Object.assign({},...await Promise.all(modules.map(n=>import('../popbus/v2/'+n+'.js'))),await import('../../utils/maggiorazione-riempimento.js'),{fingerprintRichiesta,lockCommercialVehicle:async()=>({allowed:true}),verificaPagamento:async(client,r,amount)=>(await inspectPopbusHoldAuthorizationTx(client,{requestId:r.id,userId:Number(r.cliente_id),amountCents:Math.round(amount*100)})).status});
    const writerSource=readFileSync(new URL('../popbus/v2/popbus-physical-writer-v2.js',import.meta.url),'utf8').replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'').replace(/export (async )?function /g,(_,a)=>a?'async function ':'function ');
    const write=new Function(...Object.keys(writerDeps),writerSource+'\nreturn persistiCicloFisicoLiveInTransazioneV2;')(...Object.values(writerDeps));
    await db.exec(`ALTER TABLE pixel_fermate ADD COLUMN google_geo_scade_il timestamptz;
      ALTER TABLE veicolo ADD COLUMN stato text DEFAULT 'attivo',ADD COLUMN coord geography,ADD COLUMN maggiorazione_riempimento_percentuale numeric DEFAULT 0;
      ALTER TABLE disponibilita_veicolo ADD COLUMN coord geography;
      ALTER TABLE offerte_autisti ADD COLUMN direttrice_id bigint,ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY;
      ALTER TABLE popbus_attivazioni ADD COLUMN costo numeric,ADD COLUMN ricavo numeric,ADD COLUMN tariffa numeric,ADD COLUMN expires_at timestamptz,ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY;
      CREATE TABLE IF NOT EXISTS pending(id int,start_datetime timestamptz,durata interval);
      CREATE TABLE ar_accettazioni(veicolo_id int,stato text,expires_at timestamptz,pending_id int);
      CREATE TABLE tariffe(veicolo_id int,tipo text,euro_km numeric);
      INSERT INTO tariffe VALUES(1,'standard',0.01);
      CREATE TABLE pixel_direttrici(id bigint,stato text,nodi bigint[],engine_id text,versione int);
      CREATE TABLE pixel_opportunita(id bigint,stato text,direttrice_id bigint);
      CREATE TABLE pixel_opportunita_richieste(opportunita_id bigint,richiesta_id bigint);
      CREATE TABLE popbus_attivazione_missioni(id serial,attivazione_id int,ordine int,direttrice_id bigint,corridoio_pixel_id text,nodi_territoriali bigint[],partenza timestamptz,arrivo timestamptz,piano jsonb,pixel_opportunita_id bigint);
      CREATE TABLE popbus_missione_richieste(missione_id int,richiesta_id bigint,indice_salita int,indice_discesa int);`);
    await db.query('UPDATE veicolo SET coord=ST_Point($1,$2,4326)',[points[0].lon,points[0].lat]);
    await db.query("INSERT INTO pixel_direttrici VALUES(1,'attiva',$1,'test-engine',1)",[[Number(current.origine_nodo_territoriale_id),Number(current.destinazione_nodo_territoriale_id)]]);
    await db.query("INSERT INTO pixel_opportunita VALUES(1,'candidata',1)");
    await db.query('INSERT INTO pixel_opportunita_richieste VALUES(1,$1)',[paidId]);
    const travelSeconds=3600,arrive=dep+50000+travelSeconds*1000;
    const itinerary={ok:true,routingVerificato:true,departure:dep,fineOperazioni:arrive+50000,visite:points.map((p,i)=>({...p,fermata_id:p.id,arrivo:i?arrive:dep,partenza:(i?arrive:dep)+50000,sostaSecondi:50,eventi:[{richiesta_id:paidId,tipo:i?'discesa':'salita',posti:Number(current.posti_richiesti),timestampOperazione:i?arrive:dep}]})),legs:[{metres:80000,seconds:travelSeconds,polyline:polyline.encode(points.map(p=>[p.lat,p.lon]))}]};
    const alternativa={sequenza:{ok:true},temporale:{ok:true},qualita:{ok:true},itinerario:itinerary};
    const adapted=writerDeps.adattaMissioneFermate({alternativa,richieste:[current],corridorId:'test-engine'});
    assert.equal(adapted.ok,true);
    const m=adapted.missione,movement={metres:0,seconds:60,polyline:polyline.encode([[points[0].lat,points[0].lon],[points[0].lat,points[0].lon]])};
    const cycle={vehicleId:1,richiestaIds:[paidId],baseOperativa:points[0],partenzaBase:m.departure-60000,ritornoBase:m.arrival+60000,routingFisico:{approach:movement,returnTrip:movement,transfer:null,waitingHours:0},missioni:[{vehicleId:1,schemaVersion:2,tipoItinerario:'FERMATE_FISICHE',pixelOpportunitaId:1,pixelDirettriceId:1,pixelVersione:1,corridoioPixelId:'test-engine',nodiTerritoriali:[Number(current.origine_nodo_territoriale_id),Number(current.destinazione_nodo_territoriale_id)],departure:m.departure,arrival:m.arrival,peak:Number(current.posti_richiesti),kmMissione:80,plan:{nodes:m.nodes,legs:m.legs},evaluation:{requests:m.requests},validazioneFisica:alternativa,nodiFisici:adapted.nodi}]};
    await db.query("INSERT INTO disponibilita_veicolo(veicolo_id,start,fine,giorni_esclusi,inattivita) VALUES(1,$1,$2,'{}','[]')",[new Date(cycle.partenzaBase-120000),new Date(cycle.ritornoBase+120000)]);
    await db.query('UPDATE veicolo SET maggiorazione_riempimento_percentuale=500 WHERE id=1');
    await db.query('BEGIN');
    await assert.rejects(write({client,ciclo:cycle}),/superiore al tetto autorizzato/);
    await db.query('ROLLBACK');
    await db.query('UPDATE veicolo SET maggiorazione_riempimento_percentuale=10 WHERE id=1');
    await db.query('BEGIN');
    try {const result=await write({client,ciclo:cycle});assert.equal(result.offertaId,1);assert.equal(result.numeroMissioni,1);await db.query('SET CONSTRAINTS ALL IMMEDIATE');await db.query('COMMIT');}catch(e){await db.query('ROLLBACK');throw e;}
    assert.equal((await db.query('SELECT piano FROM popbus_attivazioni WHERE id=1')).rows[0].piano.schemaVersion,2);
    assert.equal((await db.query('SELECT id FROM popbus_attivazione_missioni WHERE attivazione_id=1')).rows.length,1);
    console.log('PHYSICAL_WALLET_V2: actual writer/preflight persisted one mission; surcharge rejected');
  }else{
  const plan={coordinates:points,nodes:points.map(p=>p.id),busyStart:new Date(dep-60000).toISOString(),busyEnd:new Date(arr+60000).toISOString(),
    approach:{metres:0},returnTrip:{metres:0},legs:[{seconds:3600,metres:80000,polyline:polyline.encode(points.map(p=>[p.lat,p.lon]))}],
    evaluation:{departure:dep,arrival:arr,peak:1,times:[0,3600000],requests:[{id:paidId,start:0,end:1}]},
    requestSnapshot:[{id:paidId,fingerprint:fingerprintRichiesta(current)}]};
  await db.query("INSERT INTO disponibilita_veicolo VALUES(1,$1,$2,'{}','[]')",[new Date(dep-120000),new Date(arr+120000)]);
  await db.query("INSERT INTO popbus_attivazioni(id,stato,veicolo_id,autista_id,piano,partenza,arrivo) VALUES(1,'in_attesa_autista',1,8,$1,$2,$3)",[plan,new Date(dep),new Date(arr)]);
  await db.query("INSERT INTO offerte_autisti VALUES(1,1,8,'inviata',$1)",[new Date(Date.now()+3600000)]);
  await db.query("INSERT INTO popbus_attivazione_richieste(richiesta_id,attiva,attivazione_id,indice_salita,indice_discesa) VALUES($1,true,1,0,1)",[paidId]);
  await db.query("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=$1",[paidId]);
  }
  const acceptanceSource=readFileSync(new URL('../popbus/v2/acceptance.js',import.meta.url),'utf8')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'').replace(/export (async )?function /g,(_,a)=>a?'async function ':'function ');
  const safeStripe=class{paymentIntents={retrieve(){throw Error('UNEXPECTED_STRIPE')},capture(){throw Error('UNEXPECTED_STRIPE')}}};
  const preflightDeps=physicalTest?Object.assign({},await import('../popbus/v2/popbus-pixel-multi-acceptance-preflight.js'),await import('../popbus/v2/popbus-multimission-db-preflight.js'),await import('../popbus/v2/popbus-multimission-preflight.js')):{};
  const acceptanceDeps={...preflightDeps,lockCommercialVehicle:async()=>({allowed:true}),sameStops,verificaTurnoVeicolo,fingerprintRichiesta,
    assertConfirmationOpen,isPopbusWalletHold,inspectPopbusHoldAuthorizationTx,bindPopbusHoldPaymentTx,Stripe:safeStripe,polyline,turf,
    assegnaConducente:async(c,a)=>c.query("INSERT INTO assegnazioni_conducenti(stato,conducente_id,operatore_id,veicolo_id,attivazione_id,modalita) VALUES('assegnata',$1,$2,$3,$4,$5)",[a.conducenteId,a.operatoreId,a.veicoloId,a.attivazioneId,a.modalita]),
    process:{env:{POPBUS_CONDUCENTI_ENABLED:'true',POPBUS_MULTIMISSION_ACCEPTANCE_TEST:physicalTest?'true':'false'}},console:{log:noop,warn:noop,error:noop}};
  const accept=new Function(...Object.keys(acceptanceDeps),acceptanceSource+'\nreturn accettaAttivazione;')(...Object.values(acceptanceDeps));
  await db.query('BEGIN');
  await assert.rejects(accept(client,1,99,{modalita:'titolare'}),/non trovata|non tua/);
  await db.query('ROLLBACK');
  await db.query('BEGIN');
  const ride=await accept(client,1,8,{modalita:'titolare'});
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  await db.query('COMMIT');
  assert.equal(ride.stato,'prenotabile');
  assert.equal((await getWalletBalance(client,1)).balanceCents,10000);
  assert.equal((await db.query("SELECT stato FROM richieste_pop_bus WHERE id=$1",[paidId])).rows[0].stato,'convertita');
  assert.equal((await db.query("SELECT stato FROM offerte_autisti WHERE id=1")).rows[0].stato,'accettata');
  const afterConversion={code:200,set(){return this;},status(c){this.code=c;return this;},json(x){this.data=x;}};
  await handler['/payment-attempt/:idempotencyKey/cancel']({params:{idempotencyKey:paidKey},user:{id:1}},afterConversion);
  assert.equal(afterConversion.code,409);assert.equal(afterConversion.data.code,'POPBUS_CONFIRMED_CANCELLATION_REQUIRES_COMMERCIAL_FLOW');
  assert.equal((await getWalletBalance(client,1)).reservedCents,1700);

  const rideSource=readFileSync(new URL('../corsa/corse.service.js',import.meta.url),'utf8')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'').replace(/export (async )?function /g,(_,a)=>a?'async function ':'function ');
  const rideDeps={pool,Stripe:safeStripe,lockCommercialVehicle:async()=>({allowed:true}),inspectPopbusHoldAtEndTx,capturePopbusHoldAtEndTx,walletOperationalEnabled:()=>false,
    removeCorsa:noop,console:{log:noop,error:noop,info:noop}};
  const toggle=new Function(...Object.keys(rideDeps),rideSource+'\nreturn toggleCorsa;')(...Object.values(rideDeps));
  assert.equal((await toggle(ride.id,'start',8)).stato,'in_corso');
  assert.equal((await getWalletBalance(client,1)).balanceCents,10000);
  assert.equal((await toggle(ride.id,'end',8)).stato,'completata');
  const finalBalance=await getWalletBalance(client,1);
  assert.equal(finalBalance.balanceCents,physicalTest?8783:8800);assert.equal(finalBalance.reservedCents,0);
  assert.equal(Number((await db.query('SELECT commissione FROM pagamenti WHERE corsa_id=$1',[ride.id])).rows[0].commissione),physicalTest?1.83:1.8);
  assert.equal(intents.size,2);
  await db.exec("DELETE FROM popbus_direttrici_livello; UPDATE pixel_fermate SET attiva=false,verificata=false WHERE id IN (421,535)");
  mockWalletReady=false;
});
test('mutamento punto impedisce preautorizzazione',async()=>{
  const [p]=await cercaLivelli(params);const q=quote(p);
  await db.exec("UPDATE pixel_fermate SET nome='Candidata modificata' WHERE id=535");
  await assert.rejects(validatePixelStops(db,q,q),/Punti cambiati/);
  await db.close();
});
