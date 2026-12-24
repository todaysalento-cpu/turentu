import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolveConfirmationDeadline } from '../popbus/v2/confirmation-deadline.js';
import { verificaTerritorio } from '../popbus/v2/territorio.js';
import { PGlite } from '@electric-sql/pglite';
import { postgis } from '@electric-sql/pglite-postgis';
import { cercaLivelli } from './popbus-livelli.js';
import { cercaL2Dinamico, rileggiL2Dinamico } from './popbus-l2-dynamic.service.js';
import { validatePixelStops } from '../pixel/pixel.validation.service.js';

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
    return {...x,rowCount:x.rows.length};
  },release(){}};
  const pool={connect:async()=>client};
  const id='virtual_pop_catalogo_1234567890abcdef_standard';
  async function search(r) {
    if(!r.livelli_v3||!r.punti_da_confermare)return [];
    const [p]=await cercaLivelli({...params,origine:r.coord,destinazione:r.coordDest,partenza:r.start_datetime});
    if(!p)return [];
    return [{...quote(p),id,prezzo:12,classe:'STANDARD',fermate_catalogo_prenotabili:true,
      origine:r.coord,destinazione:r.coordDest,posti_richiesti:r.posti_richiesti,
      start_datetime:r.start_datetime,is_pool:true,veicoli_pool_ids:[1]}];
  }
  const noop=()=>{};
  const router={get:noop,post:(path,...f)=>handler[String(path)]=f.at(-1)};
  const mocks={express:{Router:()=>router},Stripe:class{paymentIntents=stripe.paymentIntents},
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
  async function send(body){
    const res={code:200,status(c){this.code=c;return this;},json(x){this.data=x;}};
    await handler['/payment-intent']({body,user:{id:1},get:()=>null},res);return res;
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
});
test('mutamento punto impedisce preautorizzazione',async()=>{
  const [p]=await cercaLivelli(params);const q=quote(p);
  await db.exec("UPDATE pixel_fermate SET nome='Candidata modificata' WHERE id=535");
  await assert.rejects(validatePixelStops(db,q,q),/Punti cambiati/);
  await db.close();
});
