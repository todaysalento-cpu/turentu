import {verificaDomanda} from '../services/search/domanda.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {resolveConfirmationDeadline} from '../services/popbus/v2/confirmation-deadline.js';
const source=readFileSync(new URL('../routes/booking.routes.js',import.meta.url),'utf8').replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'').replace('export default router;','');
function fixture(){
 const handlers={},calls=[],intents=[],sql=[];
 const env={STRIPE_SECRET_KEY:'sk_test_fake',STRIPE_BOOKING_ENABLED:'true',AR_BOOKING_ENABLED:'true',POPBUS_BOOKING_ENABLED:'true',POPBUS_AR_CHECKOUT_ENABLED:'true',PRIVATE_AR_PROVISIONAL_TEST_ENABLED:'true'};
 const r={get:(p,...f)=>handlers[String(p)]=f.at(-1),post:(p,...f)=>handlers[String(p)]=f.at(-1)};
 let group;
 const cliente={query:async(q,p)=>{sql.push([q,p]);if(q.includes('INSERT INTO public.ar_gruppi')&&q.includes("'preparazione'")){group={id:p[0],cliente_id:p[1],stato:'preparazione',expires_at:p[2]};return {rows:[],rowCount:1};}if(q.includes('SELECT * FROM public.ar_gruppi')&&group)return {rows:[group],rowCount:1};if(q.includes('UPDATE public.ar_gruppi SET stato')&&group){group={...group,stato:p[1]};return {rows:[group],rowCount:1};}if(q.includes('INSERT INTO pending'))return {rows:[{id:sql.length}],rowCount:1};return {rows:[],rowCount:0,command:q};},release(){}};
 const noop=()=>{};
 const mocks={verificaDomanda,express:{Router:()=>r},Stripe:class {paymentIntents={create:async p=>{intents.push(p);return {id:'pi_test_'+intents.length,client_secret:'fake_'+intents.length}},cancel:async()=>{}}},process:{env},uuidv4:randomUUID,
   launchEnabled:n=>env[n]==='true',requireLaunch:()=>noop,authMiddleware:noop,catalogoBookingEnabled:()=>true,isCatalogoSlot:id=>id.startsWith('virtual_pop_catalogo_'),
   pool:{connect:async()=>cliente},resolveConfirmationDeadline,lockCommercialAccountTx:noop,assertCommercialBooking:async(_,q)=>q.map(()=>[1]),isPopbusSlot:q=>String(q?.id).startsWith('virtual_pop_'),
   cercaSlotUltra:async(input,opts)=>{calls.push(opts);if(opts===undefined)return [{id:input.coord.lat<40?'priv_1':'priv_2',tipo:'privata',prezzo:25,prezzo_prima_condivisa:18,baseCondivisaRiempimento:18,percentualeCondivisaRiempimento:50,veicolo_id:input.coord.lat<40?1:2,distanzaKm:50,durata_minuti:60}];if(opts?.prenotazioneCatalogo!==true)return [];if(input.evento_id && input.evento_tratta==='ritorno' && input.ritorno_evento_confermato!==input.start_datetime)return [];const id=input.coord.lat<40?'virtual_pop_catalogo_1234567890abcdef_standard':'virtual_pop_catalogo_abcdef1234567890_standard';return [{id,prezzo:12,prezzo_massimo_popbus:15,classe:'STANDARD',is_pool:true,veicoli_pool_ids:[1],origine:input.coord,destinazione:input.coordDest}];},
   validatePixelStops:async(_,q)=>({livello_popbus:'L2',stato_territoriale:'provvisorio',origine_nodo_territoriale_id:q.origine.lat<40?1:2,destinazione_nodo_territoriale_id:q.origine.lat<40?2:1,fermate_catalogo:{salita:{...q.origine,nome:'A'},discesa:{...q.destinazione,nome:'B'}}}),
   console:{log:noop,warn:noop,error:noop}};
 new Function(...Object.keys(mocks),source)(...Object.values(mocks));
 const start={lat:39.9,lon:18.3},end={lat:40.6,lon:17.9};
 const body={tratte:[
 {ar_tratta:'andata',slot:{id:'virtual_pop_catalogo_1234567890abcdef_standard',origine:start,destinazione:end,start_datetime:new Date(Date.now()+24*3600000).toISOString(),posti_richiesti:1},prezzo_cents:1200,prezzo_massimo_popbus:15,scadenza_conferma_ore:6,livelli_v3:true,punti_da_confermare:true},
 {ar_tratta:'ritorno',slot:{id:'virtual_pop_catalogo_abcdef1234567890_standard',origine:end,destinazione:start,start_datetime:new Date(Date.now()+48*3600000).toISOString(),posti_richiesti:1},prezzo_cents:1200,prezzo_massimo_popbus:15,scadenza_conferma_ore:6,livelli_v3:true,punti_da_confermare:true}]};
 const response=()=>({code:200,set(){return this},status(c){this.code=c;return this},json(x){this.data=x;return this}});
 return {handlers,env,calls,intents,sql,body,response};
}
test('checkout capabilities follow server flags, never expose keys',()=>{const f=fixture(),res=f.response();f.handlers['/checkout-capabilities']({},res);assert.deepEqual(res.data,{oneWayCard:true,privateARLive:false,privateARTest:true,sharedAR:false,popbusAR:true});f.env.STRIPE_BOOKING_ENABLED='false';f.handlers['/checkout-capabilities']({},res);assert.equal(res.data.privateARTest,false);assert.equal(res.data.popbusAR,false);assert.doesNotMatch(JSON.stringify(res.data),/sk_test/);});
test('PopBus AR uses catalog quote on each leg and prepares only two manual authorizations together',async()=>{const f=fixture(),res=f.response();await f.handlers['/ar/popbus/payment-intents']({body:f.body,user:{id:1}},res);assert.equal(res.code,200,JSON.stringify(res.data));assert.deepEqual(f.calls,[{prenotazioneCatalogo:true},{prenotazioneCatalogo:true}]);assert.equal(f.intents.length,2);assert.ok(f.intents.every(i=>i.capture_method==='manual'&&i.amount===1200));assert.equal(res.data.confermata,false);assert.equal(res.data.cattura_abilitata,false);assert.equal(res.data.tratte.length,2);});
test('PopBus evento A/R: checkout richiede conferma esatta soltanto sul ritorno',async()=>{for(const mode of ['ok','missing','changed']){const f=fixture(),res=f.response();f.body.evento_id=128;const ret=f.body.tratte[1];if(mode==='ok')ret.ritorno_evento_confermato=ret.slot.start_datetime;if(mode==='changed')ret.ritorno_evento_confermato=f.body.tratte[0].slot.start_datetime;await f.handlers['/ar/popbus/payment-intents']({body:f.body,user:{id:1}},res);assert.equal(res.code,mode==='ok'?200:409,JSON.stringify(res.data));assert.equal(f.intents.length,mode==='ok'?2:0);}});
test('changed PopBus AR second-leg price or ceiling rejects before any payment intent',async()=>{for(const key of ['prezzo_cents','prezzo_massimo_popbus']){const f=fixture(),res=f.response();f.body.tratte[1][key]+=1;await f.handlers['/ar/popbus/payment-intents']({body:f.body,user:{id:1}},res);assert.equal(res.code,409);assert.equal(f.intents.length,0);assert.equal(res.data.preparationNotStarted,true);}});

test('Privata AR prepares both manual amounts with real group transition, rejects price or passenger mismatch before Stripe',async()=>{
 for(const mode of ['ok','price','passengers']){
  const f=fixture(),res=f.response();
  const body={tratte:f.body.tratte.map((x,i)=>({ar_tratta:x.ar_tratta,type:'privata',slot:{...x.slot,id:'priv_'+(i+1)},prezzo_cents:2500}))};
  if(mode==='price')body.tratte[1].prezzo_cents=2600;
  if(mode==='passengers')body.tratte[1].slot.posti_richiesti=2;
  await f.handlers['/ar/payment-intents,/ar/private-test/payment-intents,/ar/private/payment-intents,/ar/shared-test/payment-intents']({body,user:{id:1},path:'/ar/private-test/payment-intents'},res);
  if(mode==='ok'){assert.equal(res.code,200,JSON.stringify(res.data));assert.equal(f.intents.length,2);assert.ok(f.intents.every(i=>i.capture_method==='manual'&&i.amount===2500));assert.equal(res.data.confermata,false);assert.equal(res.data.tratte.length,2);}
  else{assert.ok(res.code>=400);assert.equal(f.intents.length,0);assert.equal(res.data.preparationNotStarted,true);}
 }
});

test('Shared AR TEST is gated, requotes both legs and releases neither as confirmed',async()=>{
 for(const mode of ['ok','off','live','price','passengers','type']){
  const f=fixture(),res=f.response();
  f.env.SHARED_AR_TEST_ENABLED=mode==='off'?'false':'true';
  if(mode==='live')f.env.STRIPE_SECRET_KEY='sk_live_fake';
  const cap=f.response();f.handlers['/checkout-capabilities']({},cap);
  assert.equal(cap.data.sharedAR,!['off','live'].includes(mode));
  const body={tratte:f.body.tratte.map((x,i)=>({ar_tratta:x.ar_tratta,type:'condivisa',slot:{...x.slot,id:'priv_'+(i+1)},prezzo_cents:1800}))};
  if(mode==='price')body.tratte[1].prezzo_cents=1801;
  if(mode==='passengers')body.tratte[1].slot.posti_richiesti=2;
  if(mode==='type')body.tratte[1].type='privata';
  await f.handlers['/ar/payment-intents,/ar/private-test/payment-intents,/ar/private/payment-intents,/ar/shared-test/payment-intents']({body,user:{id:1},path:'/ar/shared-test/payment-intents'},res);
  if(mode==='ok'){
   assert.equal(res.code,200,JSON.stringify(res.data));assert.equal(f.intents.length,2);
   assert.ok(f.intents.every(i=>i.capture_method==='manual'&&i.amount===1800&&i.metadata.tipo==='condivisa'));
   assert.equal(res.data.confermata,false);assert.equal(res.data.cattura_abilitata,false);
   const inserts=f.sql.filter(([q])=>q.includes('INSERT INTO pending'));
   assert.equal(inserts.length,2);assert.ok(inserts.every(([,p])=>p[23]==='condivisa'&&p[22]===false));
  } else{assert.ok(res.code>=400);assert.equal(f.intents.length,0);assert.equal(res.data.preparationNotStarted,true);}
 }
});

test('Wallet A/R cannot silently fall back to Stripe in any checkout type',async()=>{for(const scenario of ['privata','condivisa','popbus']){const f=fixture(),res=f.response();f.env.SHARED_AR_TEST_ENABLED='true';const body={usaWallet:true,tratte:f.body.tratte.map((x,i)=>scenario==='popbus'?x:({...x,type:scenario,slot:{...x.slot,id:'priv_'+(i+1)},prezzo_cents:scenario==='privata'?2500:1800}))};const path=scenario==='popbus'?'/ar/popbus/payment-intents':scenario==='condivisa'?'/ar/shared-test/payment-intents':'/ar/private-test/payment-intents';await f.handlers[scenario==='popbus'?path:'/ar/payment-intents,/ar/private-test/payment-intents,/ar/private/payment-intents,/ar/shared-test/payment-intents']({body,user:{id:1},path},res);assert.equal(res.code,409);assert.equal(res.data.code,'AR_WALLET_NOT_READY');assert.equal(res.data.preparationNotStarted,true);assert.equal(f.intents.length,0);}});
