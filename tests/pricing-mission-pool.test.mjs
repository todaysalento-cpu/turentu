import assert from 'node:assert/strict';
import test,{mock} from 'node:test';
const records=[
 {veicolo_id:429,euro_km:.7,posti:7,maggiorazione_riempimento_percentuale:40},
 {veicolo_id:432,euro_km:1.3,posti:7,maggiorazione_riempimento_percentuale:20},
 {veicolo_id:407,euro_km:1.3,posti:30,maggiorazione_riempimento_percentuale:40},
 {veicolo_id:430,euro_km:.7,posti:4,maggiorazione_riempimento_percentuale:50}
];
const db={query:async(sql,params)=>{
 if(sql.includes('DISTINCT ON (t.veicolo_id)'))return {rows:records.filter(v=>params[0].includes(v.veicolo_id))};
 if(sql.includes('SELECT COALESCE(posti_totali'))return {rows:[{capacita:records.find(x=>x.veicolo_id===params[0])?.posti??0}]};
 if(sql.includes('FROM tariffe t')&&sql.includes('t.veicolo_id = $1')){const v=records.find(x=>x.veicolo_id===params[0]);return {rows:v?[{...v,posti_totali:v.posti,prezzo_passeggero:0}]:[]};}
 if(sql.includes('FROM direttrici_virtuali'))return {rows:[{tipo_servizio:'SAVER',veicolo_id:407}]};
 if(sql.includes('raccolta_idonei'))return {rows:[]};
 throw Error('Unexpected SQL '+sql.slice(0,100));
}};
const origin={lat:39.9028,lon:18.365},dest={lat:40.6321,lon:17.9361};
const baseA={lat:40.2,lon:18.2},baseB={lat:39.95,lon:18.35},baseC={lat:40.35,lon:18.17};
const pickup={lat:39.89623665,lon:18.36470584,nodo_territoriale_id:'6',fermata_id:'421',nome:'Tiggiano',verificata:false};
const drop={lat:40.6484855,lon:17.9389978,nodo_territoriale_id:'3',fermata_id:'535',nome:'Brindisi',verificata:false};
const key=p=>[p.lat,p.lon].join(',');
const table=new Map();
const add=(a,b,k)=>table.set(key(a)+'>'+key(b),{distanzaKm:k,durataMs:k*45000});
add(origin,dest,99.795);add(pickup,drop,104.809);
add(baseA,origin,58.028);add(dest,baseA,65.933);add(baseB,origin,6.809);add(dest,baseB,103.578);
add(baseA,pickup,58.028);add(drop,baseA,65.933);add(baseB,pickup,6.809);add(drop,baseB,103.578);
add(baseC,pickup,57.314);add(drop,baseC,39.588);
let calls=0,broken=false;
const route=async(a,b)=>{calls++;if(broken&&key(a)===key(dest)&&key(b)===key(baseA))throw Error('ROUTING_TIMEOUT');return table.get(key(a)+'>'+key(b))??null;};
const mockPath=(p,namedExports)=>mock.module(p,{namedExports});
mockPath('../db/db.js',{pool:db});
mockPath('../utils/maps.util.js',{getDurataDistanza:route,getLocalitaSafe:async()=> 'test'});
const {calcolaPrezzo,calcolaPrezziClassiPopbus,selezionaClassiPopbus,getPopbusTargetCaps}=await import('../utils/pricing.util.js');
const {createMissionRouting,vehicleMission,poolMissions}=await import('../services/search/mission-routing.js');
const {formatResults}=await import('../services/search/formatter/search.formatter.js');
const when=new Date('2027-01-06T10:00:00Z'),now=Date.parse('2026-12-28T10:00:00Z');
const disp=(b,more={})=>({lat_base:b.lat,lon_base:b.lon,disponibile:true,start:'2026-11-19T00:00:00Z',fine:'2026-11-19T23:59:00Z',giorni_esclusi:[],inattivita:[],...more});
const mission=(a,b)=>({km_avvicinamento:a,km_riposizionamento:b});
const slot={veicoli_pool_ids:[429,432],missioni_pool:{429:mission(58.028,65.933),432:mission(6.809,103.578)}};
const price=(s,c,n=1)=>calcolaPrezzo(s,n,'pop-bus',104.809,104.809,0,c);
test('Tiggiano Brindisi: costo, classe, commissione, soglia dello stesso mezzo',async()=>{
 const standard=await price(slot,'STANDARD'),express=await price(slot,'EXPRESS');
 for(const p of [standard,express]){assert.equal(p.veicoloRiferimentoId,429);assert.equal(p.costoMissione,160.14);assert.ok(Math.abs(p.kmComplessiviOperativi-228.77)<1e-8);}
 assert.equal(standard.targetPasseggeri,4);assert.equal(Math.ceil(standard.prezzo),48);
 assert.equal(express.targetPasseggeri,3);assert.equal(Math.ceil(express.prezzo),63);
 assert.ok(Math.ceil(standard.prezzo)*4*.85>=standard.costoMissione);
 assert.ok(Math.ceil(express.prezzo)*3*.85>=express.costoMissione);
});
test('Costo intera missione: mezzo con tariffa/km maggiore puo vincere',async()=>{
 const q=await price({veicoli_pool_ids:[429,432],missioni_pool:{429:mission(200,200),432:mission(1,1)}},'EXPRESS');
 assert.equal(q.veicoloRiferimentoId,432);assert.ok(q.costoMissione<200);
});
test('Classe e capienza: esclude mezzo insufficiente, Saver usa esclusivamente mezzo idoneo',async()=>{
 const pool={veicoli_pool_ids:[429,432,407,430],missioni_pool:{429:mission(1,1),432:mission(2,2),407:mission(57.314,39.588),430:mission(0,0)}};
 const q=await price(pool,'STANDARD',6);assert.equal(q.veicoloRiferimentoId,429);assert.deepEqual(q.veicoliPoolValidi.sort((a,b)=>a-b),[407,429]);
 const s=await price(pool,'SAVER');assert.equal(s.veicoloRiferimentoId,407);assert.equal(s.targetPasseggeri,27);assert.equal(Math.ceil(s.prezzo),12);
 assert.equal(await price(pool,'EXPRESS',31),null);
});
test('Missione mancante, negativa o fallita: nessun fallback incrociato',async()=>{
 const q=await price({veicoli_pool_ids:[429,432],missioni_pool:{432:mission(6.809,103.578)}},'EXPRESS');assert.equal(q.veicoloRiferimentoId,432);assert.deepEqual(q.veicoliPoolValidi,[432]);
 assert.equal(await price({...slot,missioni_pool:{}},'EXPRESS'),null);
 assert.equal(await price({...slot,missioni_pool:{429:mission(0,-1)}},'EXPRESS'),null);
});
test('Privata rientro mancante: esclusa; ritorno esatto e prezzo 194,81',async()=>{
 const args={disp:disp(baseA),origine:origin,destinazione:dest,partenza:when,tratta:{distanzaKm:99.795,durataMs:4500000},route:createMissionRouting(route)};
 const m=await vehicleMission(args);assert.equal(m.km_avvicinamento,58.028);assert.equal(m.km_riposizionamento,65.933);
 const p=await calcolaPrezzo({veicolo_id:429},1,'privata',99.795,99.795,0,'STANDARD',m.km_avvicinamento,m.km_riposizionamento);
 assert.equal(p.prezzo,194.81);
 broken=true;try{assert.equal(await vehicleMission({...args,route:createMissionRouting(route)}),null)}finally{broken=false}
});
test('Zero soltanto per coordinate identiche; route memoizza le chiamate uguali',async()=>{
 const r=createMissionRouting(route);const n=calls;
 const out=await Promise.all([r(baseA,origin),r(baseA,origin),r(origin,origin)]);
 assert.equal(calls-n,1);assert.deepEqual(out[2],{distanzaKm:0,durataMs:0});
 assert.equal(await r({lat:3,lon:4},dest),null);
});
test('Disponibilita missione completa, esclusioni e capienza virtuale',async()=>{
 const entries=[[429,disp(baseA)],[432,disp(baseB,{disponibile:false})],[407,disp(baseC,{start:'2026-11-19 00:00:00+00',fine:'2026-11-19 23:59:00+00'})],[430,disp(baseA,{inattivita:[{start:'2027-01-06T10:00:00Z',fine:'2027-01-06T12:00:00Z'}]})]];
 const q=await poolMissions({entries,domandaIds:new Set([407]),origine:pickup,destinazione:drop,partenza:when,tratta:{distanzaKm:104.809,durataMs:4620000},immediata:false,route:createMissionRouting(route),now});
 assert.deepEqual(Object.keys(q),['407','429']);
});
test('Formatter reale: importi, soglie, pool della classe, nessuna assegnazione',async()=>{
 const result=await formatResults({coord:origin,coordDest:dest,localitaOrigine:'Tiggiano',localitaDestinazione:'Brindisi',start_datetime:when.toISOString(),posti_richiesti:1},[{...slot,id:'virtual_pop_test',tipo:'pop-bus',is_pool:true,tratta_catalogo_km:104.809,tratta_catalogo_minuti:77,livello_popbus:'L2'}]);
 const standard=result.find(x=>x.classe==='STANDARD'),express=result.find(x=>x.classe==='EXPRESS');
 assert.equal(standard.prezzo,48);assert.equal(standard.posti_necessari_break_even,4);assert.deepEqual(standard.veicoli_pool_ids,[429]);
 assert.equal(express.prezzo,63);assert.equal(express.posti_necessari_break_even,3);
 assert.equal(standard.veicolo_id,null);assert.equal(standard.confermata,false);
 assert.equal(result.some(x=>x.classe==='SAVER'),false);
});

test('Prezzo passeggero: mezzo 7 posti batte mezzo 4 posti con missione piu economica',async()=>{
 const q=await price({veicoli_pool_ids:[429,430],missioni_pool:{429:mission(58.098,44.543),430:mission(57.929,44.367)}},'EXPRESS');
 // Same rate here, but the 4-seat vehicle has slightly lower total cost.
 assert.equal(q.veicoloRiferimentoId,429);assert.equal(q.targetPasseggeri,3);
 assert.ok(Math.ceil(q.prezzo)*3*.85>=q.costoMissione);
});
test('Pool reale rilevato: costo minimo per passeggero, flotta dedicata distinta',async()=>{
 const start=records.length;
 records.push({veicolo_id:391,euro_km:1.3,posti:8},{veicolo_id:397,euro_km:1.2,posti:2},{veicolo_id:398,euro_km:1,posti:8},{veicolo_id:405,euro_km:.75,posti:7},{veicolo_id:406,euro_km:1.1,posti:8},{veicolo_id:433,euro_km:1.3,posti:8});
 const missions={391:mission(58.098,44.543),397:mission(58.098,44.543),398:mission(56.001,48.782),405:mission(58.098,44.543),406:mission(42.475,82.878),407:mission(58.098,44.543),429:mission(57.179,70.889),430:mission(57.929,44.367),432:mission(5.96,108.534),433:mission(57.929,44.367)};
 try{
  const classQuotes=await calcolaPrezziClassiPopbus({veicoli_pool_ids:records.map(x=>x.veicolo_id),missioni_pool:missions},1,104.809);
  assert.deepEqual(Object.keys(classQuotes),['SAVER','STANDARD','EXPRESS']);
  for(const [classe,atteso,target,ref] of [['SAVER',12,27,407],['STANDARD',40,8,407],['EXPRESS',62,3,405]]){
    const q=classQuotes[classe];
    assert.equal(q.veicoloRiferimentoId,ref);assert.equal(Math.ceil(q.prezzo),atteso);assert.equal(q.targetPasseggeri,target);
    assert.ok(Math.ceil(q.prezzo)*target*.85>=q.costoMissione);
    console.log('REAL_SNAPSHOT',classe,q.veicoloRiferimentoId,Math.ceil(q.prezzo),target,q.costoMissione);
  }
  for(const [classe,atteso,target] of [['STANDARD',46,4],['EXPRESS',62,3]]){
    const q=await price({veicoli_pool_ids:records.filter(x=>x.veicolo_id!==407).map(x=>x.veicolo_id),missioni_pool:missions},classe);
    assert.equal(q.veicoloRiferimentoId,405);assert.equal(Math.ceil(q.prezzo),atteso);assert.equal(q.targetPasseggeri,target);
  }
 }finally{records.splice(start)}
});
test('Copertura al centesimo anche con gruppi separati e costo frazionario',async()=>{
 const q=await price({veicoli_pool_ids:[429],missioni_pool:{429:mission(0.001,0.001)}},'STANDARD');
 const q2=await price({veicoli_pool_ids:[429],missioni_pool:{429:mission(0.001,0.001)}},'STANDARD',2);
 assert.ok(q.compensoAutista*q.targetPasseggeri+1e-8>=104.811*.7);
 assert.ok(q2.compensoAutista+(q.targetPasseggeri-2)*q.compensoAutista+1e-8>=104.811*.7);
});

test('Scelta congiunta cerca alternativa piu costosa se un minimo indipendente impedisce tre soglie distinte',()=>{
 const v=(id,target,lordo)=>({id,target,lordo,costo:100});
 const result=selezionaClassiPopbus({SAVER:[v(1,4,10),v(2,7,11)],STANDARD:[v(3,4,12),v(4,3,14)],EXPRESS:[v(5,3,15)]});
 assert.deepEqual(Object.values(result).map(x=>[x.id,x.target]),[[2,7],[3,4],[5,3]]);
});
test('Pool impossibile: non inventa un terzo livello o prezzi',()=>{
 const v=(id,target,lordo)=>({id,target,lordo,costo:100});
 const result=selezionaClassiPopbus({SAVER:[v(1,2,10)],STANDARD:[v(2,2,11)],EXPRESS:[v(3,1,13)]});
 assert.deepEqual(Object.keys(result),['SAVER','EXPRESS']);
 const one=selezionaClassiPopbus({SAVER:[v(1,1,20)],STANDARD:[v(2,1,15)],EXPRESS:[v(3,1,16)]});
 assert.deepEqual(Object.keys(one),['STANDARD']);
});
test('Eventi: stessi tetti e ordine delle classi per singola missione, nessun accorpamento A/R',async()=>{
 const q=await calcolaPrezziClassiPopbus({evento_id:119,veicoli_pool_ids:[407],missioni_pool:{407:mission(58.098,44.543)}},1,104.809);
 assert.deepEqual(Object.values(q).map(x=>[Math.ceil(x.prezzo),x.targetPasseggeri]),[[12,27],[40,8],[80,4]]);
 for(const a of Object.values(q))assert.ok(Math.ceil(a.prezzo)*a.targetPasseggeri*.85>=a.costoMissione);
});
test('Servizi storici con direttrice conservano il modello preesistente',async()=>{
 const q=await price({direttrice_id:1,veicoli_pool_ids:[407],missioni_pool:{407:mission(58.098,44.543)}},'SAVER');
 assert.equal(Math.ceil(q.prezzo),11);assert.equal(q.targetPasseggeri,30);
});

test('Soglie massime configurabili: default approvato, override ordinati, input invalidi sicuri',()=>{
 assert.deepEqual(getPopbusTargetCaps({}),{SAVER:27,STANDARD:8,EXPRESS:4});
 assert.deepEqual(getPopbusTargetCaps({POPBUS_SAVER_MAX_TARGET:'18',POPBUS_STANDARD_MAX_TARGET:'6',POPBUS_EXPRESS_MAX_TARGET:'3'}),{SAVER:18,STANDARD:6,EXPRESS:3});
 for(const bad of [{POPBUS_EXPRESS_MAX_TARGET:'0'},{POPBUS_STANDARD_MAX_TARGET:'3'},{POPBUS_SAVER_MAX_TARGET:'abc'}])assert.deepEqual(getPopbusTargetCaps(bad),{SAVER:27,STANDARD:8,EXPRESS:4});
});
test('Override applicato alla capienza fisica senza aggirare indice o costo',async()=>{
 const names=['POPBUS_SAVER_MAX_TARGET','POPBUS_STANDARD_MAX_TARGET','POPBUS_EXPRESS_MAX_TARGET'];
 const original=names.map(n=>process.env[n]);
 try{
  Object.assign(process.env,{POPBUS_SAVER_MAX_TARGET:'18',POPBUS_STANDARD_MAX_TARGET:'6',POPBUS_EXPRESS_MAX_TARGET:'3'});
  const q=await calcolaPrezziClassiPopbus({veicoli_pool_ids:[407],missioni_pool:{407:mission(58.098,44.543)}},1,104.809);
  assert.deepEqual(Object.values(q).map(x=>x.targetPasseggeri),[18,6,3]);
  for(const a of Object.values(q))assert.ok(Math.ceil(a.prezzo)*a.targetPasseggeri*.85>=a.costoMissione);
 }finally{names.forEach((n,i)=>{if(original[i]===undefined)delete process.env[n];else process.env[n]=original[i]})}
});
test('Anteprima di un altro veicolo o soglia incompatibile non annulla il tetto della classe',async()=>{
 const form={coord:origin,coordDest:dest,localitaOrigine:'Tiggiano',localitaDestinazione:'Brindisi',start_datetime:when.toISOString(),posti_richiesti:1};
 const artifact={...slot,id:'virtual_pop_test',tipo:'pop-bus',is_pool:true,tratta_catalogo_km:104.809,tratta_catalogo_minuti:77,livello_popbus:'L2'};
 const compatible={stato:'in_formazione',veicolo_riferimento_id:429,posti_in_formazione:1,ricavo_attuale:48,costo_attivazione:160.14,soglia_attivazione_lorda:188.40};
 for(const [formation,shown] of [[compatible,true],[{...compatible,veicolo_riferimento_id:432},false],[{...compatible,soglia_attivazione_lorda:240.01},false]]){
   const q=await formatResults(form,[{...artifact,formazioni_popbus:{STANDARD:formation}}]);
   const p=q.find(x=>x.classe==='STANDARD');assert.equal(p.posti_necessari_break_even,4);assert.equal(p.formazione_disponibile,shown);
   if(shown)assert.equal(p.posti_in_formazione+p.posti_mancanti_stimati,4);
   else assert.equal(p.posti_mancanti_stimati,null);
 }
});

test('Snapshot Tiggiano Lecce: Saver 7 euro per 27, copertura integrale missione e commissione',async()=>{
 const q=await calcolaPrezziClassiPopbus({veicoli_pool_ids:[407],missioni_pool:{407:mission(58.098,2.109)}},1,59.967);
 const s=q.SAVER;
 assert.equal(s.targetPasseggeri,27);
 assert.equal(Math.ceil(s.prezzo),7);
 assert.equal(s.costoMissione,156.23);
 assert.equal(s.sogliaPercentuale,0.9);
 assert.ok(7*27*.85>=s.costoMissione);
 assert.ok(7*26*.85<s.costoMissione);
 assert.ok(q.STANDARD.targetPasseggeri<=8);
 assert.ok(q.EXPRESS.targetPasseggeri<=4);
 console.log('LECCE_SNAPSHOT',Math.ceil(s.prezzo),s.targetPasseggeri,s.costoMissione);
});

test('Lecce Parma: missioni reali dello stesso mezzo, andata e ritorno quotati e coperti separatamente',async()=>{
 const out=await calcolaPrezziClassiPopbus({evento_id:119,evento_tratta:'andata',veicoli_pool_ids:[407],missioni_pool:{407:mission(57.314,4.193)}},1,60.595);
 const back=await calcolaPrezziClassiPopbus({evento_id:119,evento_tratta:'ritorno',veicoli_pool_ids:[407],missioni_pool:{407:mission(5.873,57.238)}},1,61.346);
 assert.deepEqual(Object.values(out).map(x=>[Math.ceil(x.prezzo),x.targetPasseggeri]),[[7,27],[24,8],[47,4]]);
 assert.deepEqual(Object.values(back).map(x=>[Math.ceil(x.prezzo),x.targetPasseggeri]),[[8,27],[24,8],[48,4]]);
 for(const [leg,q] of [['andata',out],['ritorno',back]])for(const [classe,a] of Object.entries(q)){
  assert.ok(Math.ceil(a.prezzo)*a.targetPasseggeri*.85>=a.costoMissione);
  console.log('EVENT_SNAPSHOT',leg,classe,Math.ceil(a.prezzo),a.targetPasseggeri,a.costoMissione);
 }
});
