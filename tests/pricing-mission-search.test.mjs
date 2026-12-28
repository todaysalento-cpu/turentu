import assert from 'node:assert/strict';
import test,{mock} from 'node:test';
const p=(lat,lon)=>({lat,lon}),origin=p(39.9028,18.365),dest=p(40.6321,17.9361);
const pickup={...p(39.89623665,18.36470584),nodo_territoriale_id:'6',fermata_id:'421',nome:'Tiggiano',verificata:false};
const drop={...p(40.6484855,17.9389978),nodo_territoriale_id:'3',fermata_id:'535',nome:'Brindisi',verificata:false};
const A=p(40.2,18.2),B=p(39.95,18.35),C=p(40.35,18.17);
const table=new Map(),key=x=>[x.lat,x.lon].join(',');
const add=(a,b,k)=>table.set(key(a)+'>'+key(b),{distanzaKm:k,durataMs:k*45000});
add(origin,dest,99.795);add(pickup,drop,104.809);
add(A,origin,58.028);add(dest,A,65.933);add(B,origin,6.809);add(dest,B,103.578);
add(A,pickup,58.028);add(drop,A,65.933);add(B,pickup,6.809);add(drop,B,103.578);
add(C,origin,57.314);add(dest,C,39.588);add(C,pickup,57.314);add(drop,C,39.588);
let broken=false, noBus=false, rawReturnBroken=false, catalogReturnBroken=false;
const route=async(a,b)=>{if(rawReturnBroken&&key(a)===key(dest)&&key(b)===key(C))return null;if(catalogReturnBroken&&key(a)===key(drop)&&key(b)===key(C))return null;if(broken&&key(a)===key(dest)&&key(b)===key(A))return {distanzaKm:0,durataMs:0};return table.get(key(a)+'>'+key(b))??null;};
const records=[{veicolo_id:429,euro_km:.7,posti:7,maggiorazione_riempimento_percentuale:40},{veicolo_id:432,euro_km:1.3,posti:7,maggiorazione_riempimento_percentuale:20},{veicolo_id:407,euro_km:1.3,posti:30,maggiorazione_riempimento_percentuale:40}];
const dr={mezzo:407,targa:'TEST',lat_base:C.lat,lon_base:C.lon,start:'2026-11-19 00:00:00+00',fine:'2026-11-19 23:59:00+00',giorni_esclusi:[],inattivita:[],posti_totali:30,raggio_km:100};
const fakeDb={query:async(sql,params)=>{
 if(sql.includes('DISTINCT ON (t.veicolo_id)'))return {rows:records.filter(v=>params[0].includes(v.veicolo_id))};
 if(sql.includes('SELECT COALESCE(posti_totali'))return {rows:[{capacita:records.find(x=>x.veicolo_id===params[0])?.posti??0}]};
 if(sql.includes('FROM tariffe t')&&sql.includes('t.veicolo_id = $1')){const v=records.find(x=>x.veicolo_id===params[0]);return {rows:v?[{...v,posti_totali:v.posti,prezzo_passeggero:0}]:[]};}
 if(sql.includes('raccolta_idonei'))return {rows:noBus?[]:[dr]};
 throw Error('Unexpected SQL '+sql.slice(0,100));
}};
const avail=(id,b)=>({veicolo_id:id,lat_base:b.lat,lon_base:b.lon,disponibile:true,is_slot:true,start:'2026-11-19T00:00:00Z',fine:'2026-11-19T23:59:00Z',giorni_esclusi:[],inattivita:[],marca:'Mercedes-Benz',modello:'V'});
const cache={tratteCache:new Map(),corseCache:new Map(),veicoloToDisponibilita:new Map([[429,avail(429,A)],[432,avail(432,B)]])};
const M=(f,namedExports)=>mock.module(f,{namedExports});
const unused=async()=>{throw Error('Unexpected stub')};
M('../db/db.js',{pool:fakeDb});M('../redis.js',{redisClient:{sMembers:async()=>[]}});
M('../utils/maps.util.js',{getDurataDistanza:route,getLocalitaSafe:async()=> 'test'});
M('../services/search/search.cache.js',{CacheStore:cache,loadCachesUltra:async()=>{}});
M('../services/production-guard/production-guard.repository.js',{getCommercialVehicleIds:async()=>new Set(cache.veicoloToDisponibilita.keys())});
M('../services/search/engine/availability.engine.js',{filterDisponibilita:async()=>({corse:[]})});
M('../services/search/popbus-livelli.js',{livelliAttivi:()=>true,cercaLivelli:async()=>[{livello:'L2',l2_dinamica:true,salita:pickup,discesa:drop,richiesta:{origine:origin,destinazione:dest},distanza_tratta_km:104.809,durata_tratta_minuti:77,stato_territoriale:'provvisorio'}]});
M('../services/search/popbus-l1.js',{l1Enabled:()=>false,cercaL1:unused});
M('../services/search/popbus-event-demand.service.js',{eventoDemandEnabled:()=>true,ritornoEventoConfermatoValido:()=>false});
M('../services/popbus/v2/formation-preview.js',{anteprimaFormazionePopbus:async()=>null});
M('../services/search/popbus-active-search.service.js',{cercaPopbusAttivate:unused});
M('../services/popbus/v2/popbus-stop-candidates.service.js',{assegnaFermatePixel:unused,cercaFermataLocalePixel:unused});
M('../services/search/popbus-formation-stops.service.js',{cercaFermateFormazionePopbus:async()=>null});
M('../services/search/popbus-raccolta.service.js',{comuniRaccolta:unused,percorrenzaConRaccolta:unused,scegliRaccoltaPopbus:unused,usaSalitaLocalePrimaDellAlternativa:unused});
M('../services/pixel/pixel-collaudo-mode.js',{pixelCollaudoEnabled:()=>false});
M('../services/pixel/pixel-stop-acquisition.service.js',{assicuraFermataLocalePopbus:unused,censisciFermateCentroPopbus:unused,ensurePixelStopsForNode:unused});
M('../services/pixel/pixel-territorial-node-resolver.service.js',{resolveOrCreateTerritorialNode:unused});
M('../services/pixel/pixel-google-provisional.service.js',{scadenzaUtileGoogle:unused});
M('../services/search/popbus-fermate-alternative.service.js',{generaCoppieFermatePopbus:unused});
M('../services/search/search-catalogo-territoriale.service.js',{cercaCatalogoPrenotabile:unused,cercaCatalogoTerritoriale:unused});
const {cercaSlotUltra}=await import('../services/search/search.service.js');
const {verificaDomanda}=await import('../services/search/domanda.mjs');
const form={coord:origin,coordDest:dest,localitaOrigine:'Tiggiano',localitaDestinazione:'Brindisi',start_datetime:'2027-01-06T10:00:00Z',posti_richiesti:1,livelli_v3:true,punti_da_confermare:true,catalogo_fermate:true};
test('Search engine e formatter: Tiggiano Brindisi, privata + Standard Express Saver, nessun veicolo dedicato assegnato',async()=>{
 const q=await cercaSlotUltra(form,{prenotazioneCatalogo:true});const priv=q.find(x=>x.id==='priv_429'),standard=q.find(x=>x.classe==='STANDARD'&&x.tipo==='pop-bus'),express=q.find(x=>x.classe==='EXPRESS'),saver=q.find(x=>x.classe==='SAVER');
 assert.equal(priv.prezzo,194.81);assert.equal(standard.prezzo,39);assert.equal(standard.posti_necessari_break_even,8);
 assert.equal(express.prezzo,63);assert.equal(express.posti_necessari_break_even,3);assert.equal(saver.prezzo,12);assert.equal(saver.posti_necessari_break_even,27);
 assert.deepEqual(saver.veicoli_pool_ids,[]);assert.equal(saver.veicolo_id,null);assert.match(saver.messaggio,/in formazione/);
 assert.equal(saver.confermata,false);assert.equal(saver.punti_da_confermare,true);
 assert.deepEqual(await verificaDomanda(fakeDb,[saver],async()=>{throw Error('No commercial dispatch') }),[[]]);
 assert.equal(standard.fermate_pixel_popbus.salita.fermata_id,'421');
});
test('Search engine: route di ritorno privata fallita non crea preventivo sottostimato; PopBus formazioni restano separate',async()=>{
 broken=true;try{const q=await cercaSlotUltra(form,{prenotazioneCatalogo:true});assert.equal(q.some(x=>x.id==='priv_429'),false);assert.equal(q.find(x=>x.classe==='STANDARD'&&x.tipo==='pop-bus')?.prezzo,39)}finally{broken=false}
});
test('Nessuna disponibilita Saver: non offre classe senza mezzo capiente',async()=>{
 noBus=true;try{const q=await cercaSlotUltra({...form,posti_richiesti:8},{prenotazioneCatalogo:true});assert.equal(q.length,0)}finally{noBus=false}
});

test('Saver: errore percorso destinazione grezza non esclude missione catalogo valida, e checkout revalida',async()=>{
 rawReturnBroken=true;
 try{
  const q=await cercaSlotUltra(form,{prenotazioneCatalogo:true});
  const saver=q.find(x=>x.classe==='SAVER');
  assert.equal(saver.prezzo,12);
  assert.equal(saver.posti_necessari_break_even,27);
  assert.deepEqual(saver.veicoli_pool_ids,[]);
  assert.deepEqual(await verificaDomanda(fakeDb,[saver],async()=>{throw Error('No commercial dispatch')}),[[]]);
 }finally{rawReturnBroken=false}
});
test('Saver: missione catalogo con ritorno realmente fallito non quotabile',async()=>{
 catalogReturnBroken=true;
 try{
  const q=await cercaSlotUltra(form,{prenotazioneCatalogo:true});
  assert.equal(q.some(x=>x.classe==='SAVER'),false);
 }finally{catalogReturnBroken=false}
});
