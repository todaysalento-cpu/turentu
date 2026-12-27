import {verificaDomanda} from './domanda.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {resolveConfirmationDeadline} from '../popbus/v2/confirmation-deadline.js';
import {verificaTerritorio} from '../popbus/v2/territorio.js';
import {isL2WalletQuote} from '../payments/popbus-wallet-rollout.js';
import { PGlite } from '@electric-sql/pglite';
import { postgis } from '@electric-sql/pglite-postgis';
import { cercaL3Domanda,rileggiL3Domanda } from './popbus-l3-demand.service.js';
import { cercaLivelli } from './popbus-livelli.js';
import { validatePixelStops } from '../pixel/pixel.validation.service.js';
import { sameStops } from '../popbus/v2/territorio.js';
Object.assign(process.env,{POPBUS_L3_DYNAMIC_DEMAND:'1',POPBUS_LIVELLI_V3:'1',POPBUS_PUNTI_PROVVISORI:'1',POPBUS_PUGLIA_DOMANDA:'1',POPBUS_L1_PAIRS:''});
const db=new PGlite({extensions:{postgis}});
await db.exec(`CREATE EXTENSION postgis;
CREATE TABLE nodi_territoriali(id bigint primary key,nome text,attivo boolean,evento_id bigint,posizione geography,codice_istat_comune text);
CREATE TABLE pixel_fermate_tratte(fermata_id bigint,stato text,livello text,origine_nodo_id bigint,destinazione_nodo_id bigint);
CREATE TABLE popbus_lati_livello(livello text,origine bigint,destinazione bigint,ruolo text,evento_id bigint,nome text,lat float8,lon float8,fermata_id bigint,verificata boolean,punto geography);
INSERT INTO nodi_territoriali VALUES(6,'Tiggiano',true,null,ST_Point(18.365,39.9028,4326),'075086'),(4,'Bari',false,null,ST_Point(16.8554,41.1252,4326),'072006'),(327,'Punto inattivo non ISTAT',false,null,ST_Point(16.8554,41.1115,4326),null),(328,'TEST PIXEL',true,null,ST_Point(16.8554,41.1115,4326),'072006'),(329,'Evento',true,1,ST_Point(16.8554,41.1115,4326),'072006');`);
const origine={lat:39.9028,lon:18.365},destinazione={lat:41.1115,lon:16.8554};
const params={pool:db,origine,destinazione,distanzaKm:216.631,durataMs:8619063,partenza:new Date(Date.now()+24*3600000),route:async()=>({distanzaKm:216.631,durataMs:8619063})};
const quote=p=>({id:'virtual_pop_catalogo_test_standard',tipo:'pop-bus',livello_popbus:'L3',origine_nodo_territoriale_id:p.salita.nodo_territoriale_id,destinazione_nodo_territoriale_id:p.discesa.nodo_territoriale_id,fermate_pixel_popbus:{salita:p.salita,discesa:p.discesa,l3_dinamica:true,richiesta:p.richiesta}});
test('Tiggiano Bari: domanda con due punti desiderati, anche su nodo ISTAT inattivo',async()=>{const [p]=await cercaLivelli(params);assert.ok(p);assert.equal(p.livello,'L3');assert.equal(p.stato_territoriale,'provvisorio');assert.equal(p.salita.nodo_territoriale_id,'6');assert.equal(p.discesa.nodo_territoriale_id,'4');assert.equal(p.salita.fermata_id,null);assert.equal(p.discesa.fermata_id,null);assert.equal(p.discesa.verificata,false);assert.equal(p.distanza_tratta_km,216.631);assert.deepEqual(p.richiesta,{origine,destinazione});const q=quote(p);assert.equal(isL2WalletQuote(q),false);const fresh=await validatePixelStops(db,q,q);assert.equal(fresh.stato_territoriale,'provvisorio');assert.equal(fresh.origine_fermata_id,null);assert.equal(fresh.destinazione_fermata_id,null);assert.equal(fresh.fermate_catalogo.l3_dinamica,true);assert.equal(await sameStops(db,{territorio_snapshot:fresh.fermate_catalogo,origine_nodo_territoriale_id:'6',destinazione_nodo_territoriale_id:'4',origine_fermata_id:null,destinazione_fermata_id:null}),false);});
test('rifiuta quote alterate o nodo inattivo non verificato come riferimento',async()=>{const [p]=await cercaL3Domanda(params);const q=quote(p);assert.ok(await rileggiL3Domanda(db,q));for(const mutate of [v=>v.fermate_pixel_popbus.discesa.lat+=0.0001,v=>v.fermate_pixel_popbus.discesa.fermata_id='999',v=>v.destinazione_nodo_territoriale_id='327',v=>v.fermate_pixel_popbus.discesa.verificata=true]){const v=structuredClone(q);mutate(v);await assert.rejects(validatePixelStops(db,v,v),/Punti cambiati/);}});
test('perimetro geografico, anticipo, classe, eventi e stessa localita',async()=>{for(const p of [{destinazione:{lat:41.9,lon:12.5}},{partenza:new Date(Date.now()+2*3600000)},{distanzaKm:150},{eventoId:1},{destinazione:{lat:39.9029,lon:18.3651}}])assert.deepEqual(await cercaL3Domanda({...params,...p}),[]);});
test('direzione esplicitamente esclusa non viene offerta',async()=>{await db.exec("INSERT INTO pixel_fermate_tratte VALUES(1,'esclusa','L3',6,4)");try{assert.deepEqual(await cercaL3Domanda(params),[]);}finally{await db.exec('DELETE FROM pixel_fermate_tratte');}});
test('flag disattivata blocca anche la rivalidazione',async()=>{const [p]=await cercaL3Domanda(params);const q=quote(p);process.env.POPBUS_L3_DYNAMIC_DEMAND='0';try{assert.deepEqual(await cercaL3Domanda(params),[]);assert.equal(await rileggiL3Domanda(db,q),null);}finally{process.env.POPBUS_L3_DYNAMIC_DEMAND='1';}});
test('coppie reali di catalogo mantengono priorita rispetto alla raccolta',async()=>{await db.exec(`INSERT INTO popbus_lati_livello VALUES('L3',6,4,'origine',null,'Fermata Tiggiano',39.9028,18.365,41,true,ST_Point(18.365,39.9028,4326)),('L3',6,4,'destinazione',null,'Fermata Bari',41.1115,16.8554,42,true,ST_Point(16.8554,41.1115,4326))`);try{const [p]=await cercaLivelli(params);assert.equal(p.salita.fermata_id,'41');assert.equal(p.discesa.fermata_id,'42');assert.equal(p.l3_dinamica,undefined);}finally{await db.exec('DELETE FROM popbus_lati_livello');}});
test('checkout carta L3 esegue il vero handler: consenso obbligatorio, manual capture, scadenza libera la riserva',async()=>{
 await db.exec(`
    DROP TABLE popbus_lati_livello;
    CREATE TABLE pixel_fermate(id bigint primary key,nodo_territoriale_id bigint,nome text,posizione geography,attiva boolean,verificata boolean,livelli_catalogo text[],google_place_id text,UNIQUE(id,nodo_territoriale_id));
    CREATE TABLE pixel_fermate_test_metadata(fermata_id bigint);
    CREATE TABLE pixel_fermate_fonti(fermata_id bigint,stato_verifica text);
    ALTER TABLE pixel_fermate_tratte ADD COLUMN ruolo text;
    CREATE TABLE richieste_pop_bus(id serial,corsa_id bigint,evento_id bigint,cliente_id int,origine geography,destinazione geography,start_datetime timestamptz,posti_richiesti int,stato text,start_node_id bigint,end_node_id bigint,classe text,origine_address text,destinazione_address text,prezzo numeric,payment_intent_id text,request_id uuid,origine_nodo_territoriale_id bigint,destinazione_nodo_territoriale_id bigint,origine_fermata_id bigint,destinazione_fermata_id bigint,scadenza_conferma_ore int,conferma_entro timestamptz,prezzo_massimo_autorizzato numeric,origine_richiesta jsonb,ar_group_id uuid,ar_vincolata boolean NOT NULL DEFAULT false);
    CREATE TABLE pagamenti(stripe_payment_intent text);
    CREATE TABLE popbus_attivazione_richieste(richiesta_id bigint,attiva boolean);
    CREATE TABLE ar_gruppi(id uuid,cliente_id int,stato text,expires_at timestamptz,popbus_checkout jsonb);
  `);
 for(const name of ['065_popbus_territorio.sql','066_popbus_verifica_corrente.sql','068_popbus_livelli.sql'])await db.exec(readFileSync(new URL('../../migrations/'+name,import.meta.url),'utf8'));
 const handlers={},intents=new Map(),cancelled=[];
 const stripe={paymentIntents:{create:async payload=>{assert.equal(payload.capture_method,'manual');const id='pi_test_l3_sim_'+(intents.size+1);const pi={...payload,id,status:'requires_capture',amount_capturable:payload.amount,client_secret:'simulated'};intents.set(id,pi);return pi;},retrieve:async id=>intents.get(id),cancel:async id=>{cancelled.push(id);const pi=intents.get(id);pi.status='canceled';return pi;}}};
 const client={query:async(sql,values)=>{const x=await db.query(sql,values);return {...x,command:sql,rows:x.rows,rowCount:x.rows.length||x.affectedRows||0}},release(){}};
 const pool={connect:async()=>client,query:client.query};const id='virtual_pop_catalogo_l3_standard';const noop=()=>{};
 async function search(r){if(!r.livelli_v3||!r.punti_da_confermare)return [];const [p]=await cercaLivelli({...params,origine:r.coord,destinazione:r.coordDest,partenza:r.start_datetime});if(!p)return [];return [{...quote(p),id,prezzo:12,classe:'STANDARD',fermate_catalogo_prenotabili:true,punti_da_confermare:true,origine:r.coord,destinazione:r.coordDest,posti_richiesti:r.posti_richiesti,start_datetime:r.start_datetime,is_pool:true,veicoli_pool_ids:[1]}];}
 const router={get:(path,...f)=>handlers[String(path)]=f.at(-1),post:(path,...f)=>handlers[String(path)]=f.at(-1)};
 const mocks={verificaDomanda,popbusWalletReady:()=>false,isL2WalletQuote,express:{Router:()=>router},Stripe:class {paymentIntents=stripe.paymentIntents},pool,uuidv4:randomUUID,cercaSlotUltra:search,catalogoBookingEnabled:()=>true,isCatalogoSlot:()=>true,isPopbusSlot:slot=>slot?.tipo==='pop-bus'||String(slot?.id).startsWith('virtual_pop_'),validatePixelStops,resolveConfirmationDeadline,authMiddleware:noop,requireLaunch:()=>noop,assertLaunchEnabled:noop,assertCommercialBooking:async()=>[[1]],lockCommercialAccountTx:noop,notifyUser:noop,driverRequestCopy:noop,clientRequestCreatedCopy:()=>({}),upsertPrenotazione:noop,process:{env:{STRIPE_SECRET_KEY:'sk_test_fake'}},console:{log:noop,warn:noop,error:()=>{}}};
 const source=readFileSync(new URL('../../routes/booking.routes.js',import.meta.url),'utf8').replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'').replace('export default router;','');new Function(...Object.keys(mocks),source)(...Object.values(mocks));
 async function send(body){const res={code:200,set(){return this},status(c){this.code=c;return this},json(x){this.data=x;return this}};await handlers['/payment-intent']({body,user:{id:1},get:()=>null},res);return res;}
 const body={prezzo:12,livelli_v3:true,punti_da_confermare:true,scadenza_conferma_ore:6,slots:[{id,origine,destinazione,start_datetime:new Date(Date.now()+25*3600000).toISOString(),posti_richiesti:1}]};
 assert.notEqual((await send({...body,punti_da_confermare:false})).code,200);assert.equal(intents.size,0);
 const res=await send(body);assert.equal(res.code,200,JSON.stringify(res.data));assert.equal(res.data.confermata,false);assert.equal(res.data.stato_territoriale,'provvisorio');assert.equal(intents.size,1);
 const [r]=(await db.query('SELECT r.*,public.popbus_punti_operativi(r) ok FROM richieste_pop_bus r')).rows;assert.equal(r.stato,'in_attesa');assert.equal(r.stato_territoriale,'provvisorio');assert.equal(r.origine_fermata_id,null);assert.equal(r.destinazione_fermata_id,null);assert.equal(r.ok,false);assert.deepEqual(r.territorio_snapshot.richiesta,{origine,destinazione});assert.equal(await verificaTerritorio(pool,stripe,r.id),'in_attesa');await assert.rejects(db.query('INSERT INTO pagamenti VALUES($1)',[r.payment_intent_id]),/NON_VALIDATO|NON_OPERATIVI/);await assert.rejects(db.query('INSERT INTO popbus_attivazione_richieste VALUES($1,true)',[r.id]),/NON_VALIDATO|NON_OPERATIVI/);await db.query("UPDATE richieste_pop_bus SET conferma_entro=now()-interval '1 minute' WHERE id=$1",[r.id]);assert.equal(await verificaTerritorio(pool,stripe,r.id),'scaduto');assert.deepEqual(cancelled,[r.payment_intent_id]);
 // Nuova richiesta e coppia realmente validata nello schema sintetico. Un punto
 // cambiato non viene accettato senza nuova autorizzazione del passeggero.
 const body2={...body,slots:[{...body.slots[0],start_datetime:new Date(Date.now()+26*3600000).toISOString()}]};const res2=await send(body2);assert.equal(res2.code,200,JSON.stringify(res2.data));const [r2]=(await db.query("SELECT * FROM richieste_pop_bus WHERE stato='in_attesa' ORDER BY id DESC LIMIT 1")).rows;
 await db.query('UPDATE nodi_territoriali SET attivo=true WHERE id=4');
 await db.exec("INSERT INTO pixel_fermate VALUES(901,6,'Collaudo fermata L3 A',ST_Point(18.365,39.9028,4326),true,true,'{L3}',null),(902,4,'Collaudo fermata L3 B',ST_Point(16.8554,41.1116,4326),true,true,'{L3}',null)");
 await db.exec("INSERT INTO popbus_direttrici_livello(livello,origine,destinazione,salita,discesa,fermata_salita,fermata_discesa,attiva) VALUES('L3',6,4,ST_Point(18.365,39.9028,4326),ST_Point(16.8554,41.1116,4326),901,902,true)");
 assert.equal(await verificaTerritorio(pool,stripe,r2.id),'in_attesa');
 await db.exec("UPDATE pixel_fermate SET posizione=ST_Point(16.8554,41.1115,4326) WHERE id=902; UPDATE popbus_direttrici_livello SET discesa=ST_Point(16.8554,41.1115,4326) WHERE livello='L3' AND origine=6 AND destinazione=4");
 assert.equal(await verificaTerritorio(pool,stripe,r2.id),'validato');const [confirmed]=(await db.query('SELECT stato_territoriale,origine_fermata_id,destinazione_fermata_id,public.popbus_punti_operativi(r) ok FROM richieste_pop_bus r WHERE id=$1',[r2.id])).rows;assert.equal(confirmed.stato_territoriale,'validato');assert.equal(confirmed.ok,true);assert.equal(String(confirmed.origine_fermata_id),'901');assert.equal(String(confirmed.destinazione_fermata_id),'902');assert.equal(intents.size,2);assert.equal(intents.get(r2.payment_intent_id).status,'requires_capture');
});
test.after(async()=>db.close());
