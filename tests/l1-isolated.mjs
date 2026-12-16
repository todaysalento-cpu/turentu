import { cercaLivelli } from '../services/search/popbus-livelli.js';
import { PGlite } from '@electric-sql/pglite';
import { postgis } from '@electric-sql/pglite-postgis';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { verificaTerritorio } from '../services/popbus/v2/territorio.js';
import { cercaL1 } from '../services/search/popbus-l1.js';
import { isPopbusSlot, validatePixelStops } from '../services/pixel/pixel.validation.service.js';
import { resolveConfirmationDeadline } from '../services/popbus/v2/confirmation-deadline.js';

const db = new PGlite({extensions:{postgis}});
await db.exec(`
CREATE EXTENSION postgis;
CREATE TABLE pixel_fermate_tratte(fermata_id bigint,stato text);
CREATE TABLE pagamenti(stripe_payment_intent text);
CREATE TABLE popbus_attivazione_richieste(richiesta_id bigint, attiva boolean);
CREATE TABLE eventi(id integer primary key,stato text,data_inizio timestamptz,data_fine timestamptz);
CREATE TABLE utente(id int primary key);
INSERT INTO utente VALUES(1);
CREATE TABLE nodi_territoriali(id bigint primary key,attivo boolean,evento_id bigint);
INSERT INTO nodi_territoriali VALUES(1,true,null),(2,true,null),(3,true,117);
CREATE TABLE pixel_fermate(id bigint primary key,nodo_territoriale_id bigint,nome text,posizione geography,
 attiva boolean,verificata boolean,livelli_catalogo text[],google_place_id text,google_geo_scade_il timestamptz);
INSERT INTO pixel_fermate VALUES
 (11,1,'Galatina',ST_Point(18.169,40.174,4326),true,true,'{L1}'),
 (22,2,'Lecce Stazione',ST_Point(18.165722,40.345681,4326),true,true,'{L1}'),
 (33,3,'Via del Mare simulata',ST_Point(18.2089769,40.365118,4326),true,true,'{}');
CREATE TABLE pixel_fermate_test_metadata(fermata_id bigint);
CREATE TABLE pixel_fermate_fonti(fermata_id bigint,stato_verifica text);
CREATE TABLE richieste_pop_bus(id serial,corsa_id bigint,evento_id integer,cliente_id int,origine geometry,destinazione geometry,start_datetime timestamptz,
 posti_richiesti int,stato text,start_node_id bigint,end_node_id bigint,classe text,origine_address text,destinazione_address text,
 prezzo numeric,payment_intent_id text,request_id uuid,origine_nodo_territoriale_id bigint,destinazione_nodo_territoriale_id bigint,
 origine_fermata_id bigint,destinazione_fermata_id bigint,scadenza_conferma_ore int,conferma_entro timestamptz,
 prezzo_massimo_autorizzato numeric,origine_richiesta jsonb,ar_group_id uuid,ar_tratta text,ar_vincolata boolean NOT NULL DEFAULT false);
INSERT INTO eventi VALUES(117,'approvato',now()+interval '112 hours',now()+interval '113 hours');
ALTER TABLE pixel_fermate ADD UNIQUE(id,nodo_territoriale_id);
ALTER TABLE richieste_pop_bus
 ADD CHECK (classe IN ('SAVER','STANDARD','EXPRESS')),
 ADD CHECK (stato IN ('in_attesa','convertita','scaduta','annullata','in_lavorazione')),
 ADD CHECK ((origine_fermata_id IS NULL)=(destinazione_fermata_id IS NULL)),
 ADD CHECK (origine_fermata_id<>destinazione_fermata_id),
 ADD CHECK ((origine_fermata_id IS NULL OR origine_nodo_territoriale_id IS NOT NULL) AND (destinazione_fermata_id IS NULL OR destinazione_nodo_territoriale_id IS NOT NULL)),
 ADD CHECK ((NOT ar_vincolata AND ar_group_id IS NULL AND ar_tratta IS NULL) OR (ar_vincolata AND ar_group_id IS NOT NULL AND ar_tratta IN ('andata','ritorno'))),
 ADD FOREIGN KEY (cliente_id) REFERENCES utente(id),
 ADD FOREIGN KEY (evento_id) REFERENCES eventi(id) ON DELETE RESTRICT,
 ADD FOREIGN KEY (start_node_id) REFERENCES nodi_territoriali(id),
 ADD FOREIGN KEY (end_node_id) REFERENCES nodi_territoriali(id),
 ADD FOREIGN KEY (origine_fermata_id,origine_nodo_territoriale_id) REFERENCES pixel_fermate(id,nodo_territoriale_id),
 ADD FOREIGN KEY (destinazione_fermata_id,destinazione_nodo_territoriale_id) REFERENCES pixel_fermate(id,nodo_territoriale_id);
CREATE TABLE ar_gruppi(id uuid,cliente_id int,stato text,expires_at timestamptz,andata_tipo text,ritorno_tipo text,
 prezzo_andata_cents int,prezzo_ritorno_cents int,payment_intent_andata text,payment_intent_ritorno text,popbus_checkout jsonb);
CREATE TABLE pending(id serial,veicolo_id int,cliente_id int,start_datetime timestamptz,posti_richiesti int,tipo_corsa text,
 prezzo numeric,distanza numeric,durata interval,expires_at timestamptz,origine geometry,destinazione geometry,stato text,
 payment_intent_id text,request_id uuid,origine_address text,destinazione_address text,corsa_id int,start_offset int,end_offset int,
 start_index_polyline int,end_index_polyline int,tratta_id int,prezzo_riempimento_concordato boolean,
 base_condivisa_riempimento numeric,percentuale_condivisa_riempimento numeric);
CREATE TABLE veicolo(id int,driver_id int);
`);
await db.exec(readFileSync(new URL('../migrations/004_popbus_confirmation_deadline.sql',import.meta.url),'utf8'));
await db.exec(readFileSync(new URL('../migrations/065_popbus_territorio.sql',import.meta.url),'utf8'));
await db.exec(readFileSync(new URL('../migrations/066_popbus_verifica_corrente.sql',import.meta.url),'utf8'));
await db.exec(readFileSync(new URL('../scripts/preflight-popbus-065.sql',import.meta.url),'utf8'));
await db.exec(readFileSync(new URL('../scripts/audit-l1.sql',import.meta.url),'utf8'));
process.env.POPBUS_L1_PAIRS='11>22,11>33,33>11';
const a={lat:40.174,lon:18.169}, b={lat:40.345681,lon:18.165722}, e={lat:40.365118,lon:18.2089769};
const when=new Date(Date.now()+96*3600000).toISOString();
const options={pool:db,origine:a,destinazione:b,distanzaKm:24,partenza:when,
 route:async()=>({distanzaKm:24,durataMs:1800000})};
const search=opts=>cercaL1({...options,...opts});
assert.equal((await search()).length,1);
for(const opt of [{origine:b,destinazione:a},{distanzaKm:40},{destinazione:e},{eventoId:117,destinazione:b},
 {route:async()=>null}]) assert.deepEqual(await search(opt),[]);
for(const sql of ["UPDATE pixel_fermate SET attiva=false","UPDATE pixel_fermate SET verificata=false",
 "UPDATE pixel_fermate SET livelli_catalogo='{L2,L3}'","UPDATE nodi_territoriali SET attivo=false",
 "INSERT INTO pixel_fermate_test_metadata VALUES(11)","INSERT INTO pixel_fermate_fonti VALUES(22,'non_ammessa')",
 "UPDATE pixel_fermate SET nome='TEST PIXEL test'","UPDATE pixel_fermate SET posizione=null"]) {
 await db.exec('BEGIN;'+sql); assert.deepEqual(await search(),[]); await db.exec('ROLLBACK');
}
console.log('PASS L1, verso, distanza, evento, routing e 8 filtri DB');
// Execute the checkout handlers with only in-memory adapters. No production module initialization.
const handlers={}; let intents=0;
const payments=new Map();
const stripe={paymentIntents:{
 create:async payload=>{
  const id='sim'+(++intents);
  const pi={...payload,id,status:'requires_capture',amount_capturable:payload.amount};
  payments.set(id,pi);return pi;
 },
 retrieve:async id=>payments.get(id),
 cancel:async id=>{payments.get(id).status='canceled';return payments.get(id);}
}};
const client={query:db.query.bind(db),release(){}};
const id='virtual_pop_catalogo_1234567890abcdef_standard';
async function quote(r) {
 const base={origine:r.coord,destinazione:r.coordDest,posti_richiesti:1,start_datetime:r.start_datetime,prezzo:12};
 const [pair]=r.livelli_v3 ? await cercaLivelli({...options,distanzaKm:55,route:simRoute(55),
 origine:r.coord,destinazione:r.coordDest,eventoId:r.evento_id,verso:r.evento_tratta}) : await search({origine:r.coord,destinazione:r.coordDest,eventoId:r.evento_id,verso:r.evento_tratta,puntiDaConfermare:r.punti_da_confermare});
 const priv={...base,id:'priv_1',tipo:'privata',veicolo_id:1,distanzaKm:24,durata_minuti:30};
 return !pair?[priv]:[priv,{...base,id,tipo:'pop-bus',evento_id:r.evento_id,evento_tratta:r.evento_tratta,
 livello_popbus:pair.livello,stato_territoriale:pair.stato_territoriale,l1_selezione:!pair.livello,fermate_catalogo_prenotabili:true,fermate_pixel_popbus:pair,origine_nodo_territoriale_id:pair.salita.nodo_territoriale_id,
 destinazione_nodo_territoriale_id:pair.discesa.nodo_territoriale_id}];
}
const noop=()=>{};
const mocks={express:{Router:()=>({post:(path,auth,fn)=>handlers[path]=fn})},Stripe:class{
 paymentIntents=stripe.paymentIntents},authMiddleware:noop,
 pool:{connect:async()=>client},uuidv4:randomUUID,cercaSlotUltra:quote,catalogoBookingEnabled:()=>true,isCatalogoSlot:()=>true,
 isPopbusSlot,validatePixelStops,resolveConfirmationDeadline,notifyUser:noop,upsertPrenotazione:noop,
 driverRequestCopy:noop,clientRequestCreatedCopy:noop,process:{env:{STRIPE_SECRET_KEY:'sk_test_fake',POPBUS_AR_CHECKOUT_ENABLED:'true'}},
 console:{log:noop,warn:noop,error:(...args)=>{if(args.at(-1)?.message) console.error(args.at(-1).name)}}};
const src=readFileSync(new URL('../routes/booking.routes.js',import.meta.url),'utf8')
 .replace(/^import .*$/gm,'').replace('export default router;','return publishPopbusAr;');
const publish=new Function(...Object.keys(mocks),src)(...Object.values(mocks));
async function send(body,path='/payment-intent'){
 const res={code:200,status(c){this.code=c;return this},json(x){this.data=x}};
 await handlers[path]({user:{id:1},body},res);
 return res;
}
const slot={id,origine:a,destinazione:b,start_datetime:when,posti_richiesti:1};
const body={slots:[slot],prezzo:12,origine_fermata_id:11,destinazione_fermata_id:22};
assert.equal((await send({...body,destinazione_fermata_id:33})).code,409);
const first=await send(body);
assert.equal(first.code,200);assert.equal(first.data.stato,'in_attesa');assert.equal(first.data.confermata,false);
assert.equal((await send(body)).code,409);assert.equal(intents,1);
const event={...slot,destinazione:e,evento_id:117,evento_tratta:'andata'};
assert.equal((await send({...body,slots:[event],destinazione_fermata_id:33})).code,200);
const rows=(await db.query('SELECT * FROM richieste_pop_bus ORDER BY id')).rows;
assert.deepEqual(rows.map(x=>[x.origine_fermata_id,x.destinazione_fermata_id,x.stato]),[[11,22,'in_attesa'],[11,33,'in_attesa']]);
assert.equal(rows[1].origine_richiesta.evento_id,117);
assert.equal(rows[1].evento_id,117);
assert.equal(rows[0].evento_id,null);
console.log('PASS singola, evento, persistenza, selezione errata e retry');
for(const type of ['privata','condivisa']){
 assert.equal((await send({type,prezzo:12,slots:[{...slot,id:'priv_1'}]})).code,200);
}
assert.deepEqual((await db.query('SELECT tipo_corsa FROM pending ORDER BY id')).rows.map(x=>x.tipo_corsa),['privata','condivisa']);
console.log('PASS Privata e prima Condivisa');
const ar={evento_id:117,tratte:['andata','ritorno'].map((ar_tratta,i)=>({ar_tratta,prezzo_cents:1200,
 origine_fermata_id:i?33:11,destinazione_fermata_id:i?11:33,slot:{...event,origine:i?e:a,destinazione:i?a:e,
 start_datetime:new Date(Date.parse(when)+(1+5*i)*3600000).toISOString()}}))};
const path='/ar/popbus/payment-intents';
const result=await send(ar,path); assert.equal(result.code,200);assert.equal(result.data.confermata,false);
assert.equal((await send(ar,path)).code,409);assert.equal(intents,6);
const [group]=(await db.query('SELECT * FROM ar_gruppi')).rows;
await publish(client,group,group.id);
const legs=(await db.query('SELECT * FROM richieste_pop_bus WHERE ar_vincolata ORDER BY id')).rows;
assert.deepEqual(legs.map(x=>[x.ar_tratta,x.origine_fermata_id,x.destinazione_fermata_id,x.stato]),
 [['andata',11,33,'in_attesa'],['ritorno',33,11,'in_attesa']]);
assert.ok(legs.every(x=>x.origine_richiesta.evento_id===117 && x.evento_id===117));
assert.deepEqual(legs.map(x=>x.start_datetime.toISOString()),ar.tratte.map(x=>x.slot.start_datetime));
console.log('PASS evento A/R simulato, orari, retry e finalizzazione locale');

process.env.POPBUS_L1_DYNAMIC='1';
assert.deepEqual(await search({origine:b,destinazione:a}),[]);
delete process.env.POPBUS_L1_PAIRS;
assert.equal((await search({origine:b,destinazione:a})).length,1);
await db.exec("INSERT INTO pixel_fermate_tratte VALUES(11,'collaudo')");
assert.deepEqual(await search(),[]);
await db.exec('DELETE FROM pixel_fermate_tratte');
console.log('PASS L1 dinamico, precedenza elenco manuale, esclusione vincoli direzionali, evento_id');
process.env.POPBUS_PUNTI_PROVVISORI='1';
await db.exec("UPDATE pixel_fermate SET verificata=false WHERE id=11");
assert.deepEqual(await search(),[]);
assert.equal((await search({puntiDaConfermare:true}))[0].stato_territoriale,'parziale');
const timed=h=>new Date(Date.parse(when)+h*3600000).toISOString();
const provisional=h=>({...body,punti_da_confermare:true,slots:[{...slot,start_datetime:timed(h)}]});
assert.equal((await send({...provisional(10),usaWallet:true})).code,409);
assert.equal((await send({...provisional(10),punti_da_confermare:false})).code,409);
const response=await send(provisional(10));
assert.equal(response.code,200);
assert.equal(response.data.stato_territoriale,'parziale');
assert.equal(response.data.confermata,false);
assert.equal((await send(provisional(10))).code,409);
assert.equal(intents,7);
for (const k of ['currency','amount','capture_method']) assert.equal(payments.get('sim1')[k],payments.get('sim7')[k]);
assert.equal(payments.get('sim7').capture_method,'manual');
const rid=response.data.pending[0].id;
const pool={connect:async()=>client};
await assert.rejects(db.query('INSERT INTO popbus_attivazione_richieste VALUES($1,true)',[rid]),/NON_VALIDATO/);
await assert.rejects(db.exec("INSERT INTO pagamenti VALUES('sim7')"),/NON_VALIDATO/);
await assert.rejects(db.query("UPDATE richieste_pop_bus SET stato='convertita' WHERE id=$1",[rid]),/guard|PUNTI_NON_OPERATIVI/);
assert.equal(await verificaTerritorio(pool,stripe,rid),'in_attesa');
await db.exec("UPDATE pixel_fermate SET verificata=true,nome='Modificata' WHERE id=11");
assert.equal(await verificaTerritorio(pool,stripe,rid),'in_attesa');
await db.exec("UPDATE pixel_fermate SET nome='Galatina' WHERE id=11");
payments.get('sim7').status='requires_action';
assert.equal(await verificaTerritorio(pool,stripe,rid),'in_autorizzazione');
payments.get('sim7').status='requires_capture';
assert.equal(await verificaTerritorio(pool,stripe,rid),'validato');
await db.query('INSERT INTO popbus_attivazione_richieste VALUES($1,true)',[rid]);
console.log('PASS stessa preautorizzazione, blocco attivazione, verifica Stripe, punti invariati');
await db.exec("UPDATE pixel_fermate SET verificata=false");
const both=await send(provisional(12));
assert.equal(both.data.stato_territoriale,'provvisorio');
const expired=both.data.pending[0].id;
await assert.rejects(db.query("UPDATE richieste_pop_bus SET conferma_entro=now()-interval '1 minute' WHERE id=$1",[expired]),/non puo essere modificata/);
const realNow=Date.now;
Date.now=()=>realNow()+120*3600000;
assert.equal(await verificaTerritorio(pool,stripe,expired),'scaduto');
Date.now=realNow;
assert.equal(payments.get('sim8').status,'canceled');
console.log('PASS doppio provvisorio e annullamento preautorizzazione scaduta');
const mixed={...ar,tratte:ar.tratte.map((l,i)=>({...l,punti_da_confermare:true,slot:{...l.slot,start_datetime:timed(15+i*4)}}))};
const resAr=await send(mixed,path);
assert.equal(resAr.code,200);
const [group2]=(await db.query('SELECT * FROM ar_gruppi WHERE id=$1',[resAr.data.ar_group_id])).rows;
await publish(client,group2,group2.id);
const [firstLeg]=(await db.query('SELECT id FROM richieste_pop_bus WHERE ar_group_id=$1',[group2.id])).rows;
assert.equal(await verificaTerritorio(pool,stripe,firstLeg.id),'in_attesa');
await db.exec("UPDATE pixel_fermate SET verificata=true");
assert.equal(await verificaTerritorio(pool,stripe,firstLeg.id),'validato');
assert.equal((await db.query("SELECT id FROM richieste_pop_bus WHERE ar_group_id=$1 AND stato_territoriale='validato'",[group2.id])).rows.length,2);
console.log('PASS evento A/R provvisorio, due preautorizzazioni e sblocco atomico');
await db.exec(`
 INSERT INTO nodi_territoriali VALUES(8,true,null),(7,true,null);
 INSERT INTO pixel_fermate VALUES
 (16,8,'Tricase',ST_Point(18.35,39.93,4326),true,false,'{L3}'),
 (17,7,'Lecce',ST_Point(18.16,40.34,4326),true,false,'{L3}');
 INSERT INTO richieste_pop_bus(id,stato,origine_fermata_id,destinazione_fermata_id,
 origine_nodo_territoriale_id,destinazione_nodo_territoriale_id,payment_intent_id)
 VALUES(1200,'in_attesa',16,17,8,7,'simlegacy');
`);
const eligible=async()=> (await db.query('SELECT public.popbus_punti_operativi(r) AS ok FROM richieste_pop_bus r WHERE id=1200')).rows[0].ok;
assert.equal(await eligible(),false);
await assert.rejects(db.exec("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=1200"),/PUNTI_NON_OPERATIVI/);
await assert.rejects(db.exec("INSERT INTO popbus_attivazione_richieste VALUES(1200,true)"),/PUNTI_NON_OPERATIVI/);
await assert.rejects(db.exec("INSERT INTO pagamenti VALUES('simlegacy')"),/PUNTI_NON_OPERATIVI/);
await db.exec('UPDATE pixel_fermate SET verificata=true WHERE id IN (16,17)');
assert.equal(await eligible(),false);
await db.exec("UPDATE pixel_fermate SET livelli_catalogo='{L1}' WHERE id IN (16,17)");
assert.equal(await eligible(),true);
console.log('PASS scenario 1200, blocchi operativi e controllo positivo L1');
await db.exec(`
 ALTER TABLE nodi_territoriali ADD COLUMN nome text DEFAULT 'Comune';
 ALTER TABLE pixel_fermate_tratte ADD COLUMN livello text, ADD COLUMN origine_nodo_id bigint,
 ADD COLUMN destinazione_nodo_id bigint, ADD COLUMN ruolo text;`);
await db.exec(`ALTER TABLE pixel_fermate_tratte
 ADD CHECK(stato IN ('collaudo','attiva','esclusa')),
 ADD CHECK(livello IN ('L2','L3')),
 ADD CHECK(ruolo IN ('origine','destinazione','intermedia')),
 ADD CHECK(origine_nodo_id<>destinazione_nodo_id),
 ADD PRIMARY KEY(origine_nodo_id,destinazione_nodo_id,livello,fermata_id);`);
await db.exec(readFileSync(new URL('../migrations/068_popbus_livelli.sql',import.meta.url),'utf8'));
await db.exec(`INSERT INTO popbus_direttrici_livello(livello,origine,destinazione,salita,discesa,attiva)
 SELECT l,x.nodo_territoriale_id,y.nodo_territoriale_id,x.posizione,y.posizione,true
 FROM pixel_fermate x CROSS JOIN pixel_fermate y CROSS JOIN unnest(ARRAY['L1','L2','L3']) l
 WHERE (x.id,y.id) IN ((11,22),(11,33),(33,11));
 UPDATE pixel_fermate SET attiva=false WHERE id IN (11,22,33);`);
const simRoute=km=>async()=>({distanzaKm:km,durataMs:3600000});
const findLevel=(km,opts={})=>cercaLivelli({...options,distanzaKm:km,route:simRoute(km),...opts});
assert.deepEqual(await findLevel(55),[]);
process.env.POPBUS_LIVELLI_V3='1';
for(const [km,level] of [[39.99,'L1'],[40,'L2'],[55,'L2'],[150,'L2'],[151,'L3']]){
 const [pair]=await findLevel(km);
 assert.equal(pair.livello,level);
 assert.equal(pair.salita.fermata_id,null);
 assert.equal(pair.discesa.livello,level);
}
assert.deepEqual(await findLevel(55,{partenza:new Date().toISOString()}),[]);
assert.deepEqual(await findLevel(55,{origine:b,destinazione:a}),[]);
assert.deepEqual(await findLevel(55,{route:simRoute(39)}),[]);
assert.deepEqual(await findLevel(55,{route:simRoute(70)}),[]);
assert.deepEqual(await findLevel(55,{origine:e}),[]);
await db.exec("UPDATE popbus_direttrici_livello SET attiva=false WHERE livello='L2'");
assert.deepEqual(await findLevel(55),[]);
await db.exec("UPDATE popbus_direttrici_livello SET attiva=true");
console.log('PASS L1/L2/L3 senza fermate, confini, verso, raggio, deviazione, nessun declassamento');
const req3={slots:[{...slot,start_datetime:timed(30)}],prezzo:12,livelli_v3:true,punti_da_confermare:true};
assert.equal((await send({...req3,usaWallet:true})).code,409);
assert.equal((await send({...req3,punti_da_confermare:false})).code,409);
const checkout=await send(req3);
assert.equal(checkout.code,200);
assert.equal(checkout.data.confermata,false);
assert.equal((await send(req3)).code,409);
const key3=checkout.data.pending[0].id;
const saved=async()=> (await db.query('SELECT r.*,public.popbus_punti_operativi(r) ok FROM richieste_pop_bus r WHERE id=$1',[key3])).rows[0];
assert.equal((await saved()).territorio_snapshot.livello,'L2');
assert.equal((await saved()).origine_fermata_id,null);
assert.equal(await verificaTerritorio(pool,stripe,key3),'in_attesa');
assert.equal((await saved()).ok,false);
await assert.rejects(db.query('INSERT INTO popbus_attivazione_richieste VALUES($1,true)',[key3]),/NON_VALIDATO/);
const ar3={evento_id:117,tratte:ar.tratte.map((l,i)=>({...l,origine_fermata_id:null,destinazione_fermata_id:null,
 livelli_v3:true,punti_da_confermare:true,slot:{...l.slot,start_datetime:timed(i?22:14)}}))};
const res3=await send(ar3,path);
assert.equal(res3.code,200);
assert.equal((await send(ar3,path)).code,409);
const g3=(await db.query('SELECT * FROM ar_gruppi WHERE id=$1',[res3.data.ar_group_id])).rows[0];
await publish(client,g3,g3.id);
const leg3=(await db.query('SELECT * FROM richieste_pop_bus WHERE ar_group_id=$1 ORDER BY start_datetime',[g3.id])).rows;
assert.deepEqual(leg3.map(l=>[l.evento_id,l.ar_tratta,l.territorio_snapshot.livello,l.stato]),[[117,'andata','L2','in_attesa'],[117,'ritorno','L2','in_attesa']]);
console.log('PASS L2 singola e evento 117 A/R senza fermate, consenso, carta, retry, persistenza');
await db.exec(`UPDATE pixel_fermate SET attiva=true,verificata=true,livelli_catalogo='{L2}' WHERE id IN (11,22,33);
 UPDATE popbus_direttrici_livello SET fermata_salita=origine*11,fermata_discesa=destinazione*11 WHERE livello='L2';
 INSERT INTO pixel_fermate_tratte VALUES(11,'collaudo','L2',1,2,'origine');`);
assert.equal(await verificaTerritorio(pool,stripe,key3),'in_attesa');
assert.deepEqual(await findLevel(55),[]);
await assert.rejects(db.exec("UPDATE pixel_fermate_tratte SET stato='operativa'"),/check constraint/i);
for(const [state,level,from,to,role] of [
 ['esclusa','L2',1,2,'origine'],['attiva','L2',2,1,'destinazione'],
 ['attiva','L2',1,2,'intermedia'],['attiva','L2',1,2,'destinazione'],['attiva','L3',1,2,'origine']
]){
 await db.query('UPDATE pixel_fermate_tratte SET stato=$1,livello=$2,origine_nodo_id=$3,destinazione_nodo_id=$4,ruolo=$5',
   [state,level,from,to,role]);
 assert.deepEqual(await findLevel(55),[]);
 assert.equal(await verificaTerritorio(pool,stripe,key3),'in_attesa');
}
await db.exec(`UPDATE pixel_fermate_tratte SET livello='L2';
 INSERT INTO pixel_fermate_tratte VALUES(22,'attiva','L2',1,2,'destinazione');`);
assert.equal((await findLevel(55)).length,1);
assert.equal(await verificaTerritorio(pool,stripe,key3),'validato');
assert.equal((await saved()).ok,true);
await db.exec("UPDATE pixel_fermate_tratte SET stato='esclusa' WHERE fermata_id=22");
assert.equal((await saved()).ok,false);
await db.exec("UPDATE pixel_fermate_tratte SET stato='attiva' WHERE fermata_id=22");
assert.equal((await saved()).ok,true);
assert.equal(await verificaTerritorio(pool,stripe,leg3[0].id),'in_attesa');
await db.exec(`INSERT INTO pixel_fermate_tratte VALUES
 (11,'attiva','L2',1,3,'origine'),(11,'attiva','L2',3,1,'destinazione');`);
assert.equal(await verificaTerritorio(pool,stripe,leg3[0].id),'validato');
console.log('PASS vincoli Render, attiva, esclusa, verso inverso, ruolo, livello e revoca singola');
await db.exec("UPDATE popbus_direttrici_livello SET attiva=false WHERE livello='L2'");
assert.equal((await saved()).ok,false);
console.log('PASS collaudo escluso, assegnazione esatta, rivalidazione A/R, revoca');
// I riferimenti territoriali non sostituiscono una direttrice revocata.
process.env.POPBUS_NODI_DOMANDA='L1:1>2;L2:1>2,3;L2:3>1;L3:1>2';
await db.exec(`ALTER TABLE nodi_territoriali ADD COLUMN posizione geography;
 UPDATE nodi_territoriali n SET posizione=f.posizione FROM pixel_fermate f WHERE f.nodo_territoriale_id=n.id;
 UPDATE eventi SET data_inizio=now()+interval '140 hours',data_fine=now()+interval '142 hours';`);
assert.deepEqual(await findLevel(55),[]);
await db.exec('DELETE FROM popbus_direttrici_livello');
for(const [km,l] of [[24,'L1'],[55,'L2'],[170,'L3']]){
 const [pair]=await findLevel(km);
 assert.equal(pair.livello,l);
 assert.equal(pair.salita.riferimento_nodo,true);
 assert.equal(pair.discesa.fermata_id,null);
 assert.match(pair.salita.nome,/punto da definire/);
}
assert.deepEqual(await findLevel(55,{origine:b,destinazione:a}),[]);
assert.deepEqual(await findLevel(55,{route:async()=>null}),[]);
assert.deepEqual(await findLevel(55,{destinazione:e}),[]);
assert.equal((await findLevel(55,{destinazione:e,eventoId:117})).length,1);
assert.equal((await findLevel(55,{origine:e,destinazione:a,eventoId:117,verso:'ritorno'})).length,1);
await db.exec('UPDATE eventi SET data_fine=NULL');
assert.deepEqual(await findLevel(55,{origine:e,destinazione:a,eventoId:117,verso:'ritorno'}),[]);
const request={...req3,slots:[{...slot,start_datetime:timed(35)}]};
const receipt=await send(request);
assert.equal(receipt.code,200);
assert.equal(receipt.data.confermata,false);
assert.equal((await send(request)).code,409);
const demandId=receipt.data.pending[0].id;
const demand=(await db.query('SELECT r.*,public.popbus_punti_operativi(r) ok FROM richieste_pop_bus r WHERE id=$1',[demandId])).rows[0];
assert.equal(demand.ok,false);
assert.equal(demand.territorio_snapshot.solo_nodi,true);
assert.equal(demand.origine_fermata_id,null);
assert.equal(demand.destinazione_fermata_id,null);
assert.equal(await verificaTerritorio(pool,stripe,demandId),'in_attesa');
await assert.rejects(db.query('INSERT INTO pagamenti VALUES($1)',[demand.payment_intent_id]),/NON_VALIDATO/);
delete process.env.POPBUS_NODI_DOMANDA;
assert.deepEqual(await findLevel(55),[]);
console.log('PASS domanda su nodi L1/L2/L3, verso, revoca, evento, carta, retry e incasso bloccato');
process.env.POPBUS_PUGLIA_DOMANDA='1';
const {rileggiDomanda}=await import('../services/search/popbus-livelli.js');
for(const [km,level] of [[24,'L1'],[55,'L2'],[170,'L3']]){
 const [pair]=await findLevel(km);
 assert.equal(pair?.livello,level);
 assert.equal(pair.stato_territoriale,'provvisorio');
 assert.equal(pair.salita.fermata_id,null);
 assert.equal((await rileggiDomanda(db,level,1,2,null,'andata'))?.solo_nodi,true);
}
assert.equal((await findLevel(55,{destinazione:e,eventoId:117})).length,1);
assert.deepEqual(await findLevel(55,{origine:e,destinazione:a,eventoId:117,verso:'ritorno'}),[]);
await db.exec("UPDATE eventi SET data_fine=data_inizio+interval '2 hours'");
assert.equal((await findLevel(55,{origine:e,destinazione:a,eventoId:117,verso:'ritorno'})).length,1);
assert.deepEqual(await findLevel(55,{destinazione:e}),[]);
await db.exec("UPDATE pixel_fermate_tratte SET stato='esclusa' WHERE origine_nodo_id=1 AND destinazione_nodo_id=2");
assert.deepEqual(await findLevel(55),[]);
assert.equal(await rileggiDomanda(db,'L2',1,2,null,'andata'),null);
assert.equal((await findLevel(55,{origine:b,destinazione:a})).length,1);
const tiggiano={lat:39.903,lon:18.366},tricase={lat:39.9302,lon:18.3584};
await db.exec("UPDATE nodi_territoriali SET posizione=ST_GeogFromText('POINT(18.366 39.903)') WHERE id=1; UPDATE nodi_territoriali SET posizione=ST_GeogFromText('POINT(18.3584 39.9302)') WHERE id=2");
assert.equal((await findLevel(4,{origine:tiggiano,destinazione:tricase}))[0]?.livello,'L1');
await db.exec("UPDATE nodi_territoriali SET posizione=ST_GeogFromText('POINT(16.60 40.66)') WHERE id=1");
assert.equal(await rileggiDomanda(db,'L1',1,2,null,'andata'),null);
delete process.env.POPBUS_PUGLIA_DOMANDA;
console.log('PASS Puglia, tre livelli, eventi A/R, esclusione, inversa, Tiggiano simulato, fuori regione');
await db.close();
