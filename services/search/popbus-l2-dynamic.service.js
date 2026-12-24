// L2 dinamica: raccolta domanda, non autorizzazione di esercizio.
import { readFileSync } from 'node:fs';
import { classePercorrenza, QUALITA_PERCORRENZA } from '../popbus/v2/model.js';
import { getDurataDistanza } from '../../utils/maps.util.js';

// Limite geografico teorico: 150 km + 20% deviazione. Nessuna soglia fissa di accesso.
export const L2_COLLECTION_RADIUS_METERS = 180000;
export const L2_COLLECTION_ACCESS_MS = Infinity;
// Preseleziona i sei punti piu vicini per lato; poi ordina per tempo stradale.
const MAX_SIDE = 6;
export const l2SearchRadius = km => Math.min(L2_COLLECTION_RADIUS_METERS,
  Math.max(0, (km*(1+QUALITA_PERCORRENZA.MEDIA.maxDeviazionePct/100)-40)*1000));
const valid = p => Number.isFinite(p?.lat) && Number.isFinite(p?.lon) &&
  Math.abs(p.lat)<=90 && Math.abs(p.lon)<=180 && (p.lat!==0 || p.lon!==0);
const validId = id => /^[1-9]\d*$/.test(String(id)) && Number.isSafeInteger(Number(id));
const same = (a,b) => a.lat===b.lat && a.lon===b.lon;
const metrics = r => Number.isFinite(r?.distanzaKm) && Number.isFinite(r?.durataMs) &&
  r.distanzaKm>0 && r.durataMs>0;
let boundary;
const region = () => boundary ??= readFileSync(new URL('./puglia.geojson',import.meta.url),'utf8');

export const l2DynamicEnabled = () => process.env.POPBUS_L2_DYNAMIC_DEMAND==='1' &&
  process.env.POPBUS_LIVELLI_V3==='1' && process.env.POPBUS_PUNTI_PROVVISORI==='1' &&
  process.env.POPBUS_PUGLIA_DOMANDA==='1' && !process.env.POPBUS_L1_PAIRS?.trim();

const areaSql = `WITH p AS (SELECT ST_SetSRID(ST_Point($1,$2),4326) geom,
 ST_SetSRID(ST_GeomFromGeoJSON($3::text),4326) region),
 area AS (SELECT geom FROM p WHERE ST_Covers(region,geom))`;
// I nodi ISTAT censiti ma inattivi valgono solo come riferimenti della domanda.
const eligibleNode = `(n.attivo OR n.codice_istat_comune ~ '^(071|072|073|074|075|110)[0-9]{3}$')
 AND n.evento_id IS NULL AND n.posizione IS NOT NULL
 AND NOT ST_IsEmpty(n.posizione::geometry)
 AND (ST_X(n.posizione::geometry)<>0 OR ST_Y(n.posizione::geometry)<>0)
 AND n.nome !~* '^[[:space:]]*(\\[TEST PIXEL\\]|TEST PIXEL)'`;
const pointSql = areaSql+`
 SELECT f.id,f.nome,f.nodo_territoriale_id nodo,ST_Y(f.posizione::geometry) lat,
 ST_X(f.posizione::geometry) lon,(f.attiva AND f.verificata) verificata
 FROM area p CROSS JOIN public.pixel_fermate f
 JOIN public.nodi_territoriali n ON n.id=f.nodo_territoriale_id
 WHERE ${eligibleNode}
 AND f.posizione IS NOT NULL AND NOT ST_IsEmpty(f.posizione::geometry)
 AND (ST_X(f.posizione::geometry)<>0 OR ST_Y(f.posizione::geometry)<>0)
 AND 'L2'=ANY(f.livelli_catalogo)
 AND f.google_place_id IS NULL
 AND f.nome !~* '^[[:space:]]*(\\[TEST PIXEL\\]|TEST PIXEL|.*riferimento.*)'
 AND NOT EXISTS(SELECT FROM public.pixel_fermate_test_metadata t WHERE t.fermata_id=f.id)
 AND NOT EXISTS(SELECT FROM public.pixel_fermate_fonti t WHERE t.fermata_id=f.id AND t.stato_verifica='non_ammessa')
 AND ST_Covers(ST_SetSRID(ST_GeomFromGeoJSON($3::text),4326),f.posizione::geometry)
 AND ST_Covers(ST_SetSRID(ST_GeomFromGeoJSON($3::text),4326),n.posizione::geometry)
 AND ST_DWithin(p.geom::geography,f.posizione::geography,$4::float8)
 AND ($5::bigint IS NULL OR f.id=$5)
 ORDER BY ST_Distance(p.geom::geography,f.posizione::geography),(f.attiva AND f.verificata) DESC,f.id
 LIMIT $6`;
const nodeSql = areaSql+`
 SELECT n.id nodo,n.nome
 FROM area p CROSS JOIN public.nodi_territoriali n
 WHERE ${eligibleNode}
 AND ST_Covers(ST_SetSRID(ST_GeomFromGeoJSON($3::text),4326),n.posizione::geometry)
 ORDER BY ST_Distance(p.geom::geography,n.posizione::geography),n.id LIMIT 1`;

function candidate(r) {
  return {nome:r.nome.replace(/\s+/g,' ').trim()+' - punto L2 da confermare',
    lat:Number(r.lat),lon:Number(r.lon),nodo_territoriale_id:String(r.nodo),
    fermata_id:String(r.id),verificata:false,da_confermare:true,livello:'L2',
    l2_dinamica:true,fermata_verificata:r.verificata===true};
}
function requested(p,n) {
  return {nome:'Punto richiesto L2 - fermata da definire',lat:p.lat,lon:p.lon,
    nodo_territoriale_id:String(n.nodo),fermata_id:null,verificata:false,
    da_confermare:true,livello:'L2',riferimento_nodo:true,l2_dinamica:true};
}
async function candidates(db,p,id=null,radius=L2_COLLECTION_RADIUS_METERS) {
  const {rows}=await db.query(pointSql,[p.lon,p.lat,region(),radius,id,id?1:MAX_SIDE]);
  return rows.filter(r=>validId(r.id)&&validId(r.nodo)&&valid({lat:Number(r.lat),lon:Number(r.lon)})).map(candidate);
}
async function reference(db,p) {
  const {rows}=await db.query(nodeSql,[p.lon,p.lat,region()]);
  return rows.length===1 && validId(rows[0].nodo) ? requested(p,rows[0]) : null;
}
async function excluded(db,a,b) {
  if (!a.fermata_id&&!b.fermata_id) return false;
  const {rows}=await db.query(`SELECT 1 FROM public.pixel_fermate_tratte
 WHERE livello='L2' AND stato='esclusa' AND origine_nodo_id=$1 AND destinazione_nodo_id=$2
 AND fermata_id=ANY($3::bigint[]) LIMIT 1`,[a.nodo_territoriale_id,b.nodo_territoriale_id,
    [a.fermata_id,b.fermata_id].filter(Boolean)]);
  return rows.length>0;
}
const pair = (salita,discesa,bus,access,exit,origine,destinazione) => ({
  salita,discesa,livello:'L2',l2_dinamica:true,stato_territoriale:'provvisorio',
  richiesta:{origine:{lat:origine.lat,lon:origine.lon},destinazione:{lat:destinazione.lat,lon:destinazione.lon}},
  accesso_salita_minuti:access.durataMs/60000, accesso_discesa_minuti:exit.durataMs/60000,
  accesso_salita_km:access.distanzaKm, accesso_discesa_km:exit.distanzaKm,
  distanza_tratta_km:bus.distanzaKm,durata_tratta_minuti:bus.durataMs/60000,
  durata_totale_minuti:(access.durataMs+bus.durataMs+exit.durataMs)/60000
});
const zero={distanzaKm:0,durataMs:0};

export async function cercaL2Dinamico({pool,origine,destinazione,distanzaKm,durataMs,
  partenza,eventoId=null,route=getDurataDistanza}) {
  if(!l2DynamicEnabled() || eventoId!=null || !(Date.parse(partenza)>Date.now()+6*3600000) ||
    !valid(origine)||!valid(destinazione)||same(origine,destinazione)||
    classePercorrenza({},distanzaKm)!=='MEDIA') return [];
  let direct={distanzaKm,durataMs};
  if(!metrics(direct)) direct=await route(origine,destinazione);
  if(!metrics(direct)||classePercorrenza({},direct.distanzaKm)!=='MEDIA')return [];
  const radius=l2SearchRadius(direct.distanzaKm);
  const a=await candidates(pool,origine,null,radius),b=await candidates(pool,destinazione,null,radius);
  const refA=await reference(pool,origine),refB=await reference(pool,destinazione);
  // Il nodo e' solamente un riferimento per persistere la domanda; non e' una fermata.
  if(!refA||!refB)return [];
  const cache=new Map();
  async function leg(from,to) {
    if(same(from,to))return zero;
    if(same(from,origine)&&same(to,destinazione))return direct;
    const k=[from.lat,from.lon,to.lat,to.lon].join(',');
    if(!cache.has(k))cache.set(k,(async()=>{try{const r=await route(from,to);return metrics(r)?r:null;}catch{return null;}})());
    return cache.get(k);
  }
  // Valuta prima gli accessi reali, in modo da non privilegiare il solo raggio in linea d'aria.
  // Il punto fisico piu vicino resta eleggibile anche oltre 15 minuti, se la tratta e' compatibile.
  const incoming=[],outgoing=[];
  for(const s of [...a,refA]){
    const access=await leg(origine,s);
    if(access&&access.distanzaKm*1000<=radius+1e-6)incoming.push({s,access});
  }
  for(const d of [...b,refB]){
    const exit=await leg(d,destinazione);
    if(exit&&exit.distanzaKm*1000<=radius+1e-6)outgoing.push({d,exit});
  }
  const choices=[];
  for(const {s,access} of incoming)for(const {d,exit} of outgoing) {
    const count=Number(!!s.fermata_id)+Number(!!d.fermata_id);
    if(count&&s.nodo_territoriale_id!==d.nodo_territoriale_id&&!same(s,d))
      choices.push({s,d,access,exit,count});
  }
  const confirmed=x=>Number(x.s.fermata_verificata===true)+Number(x.d.fermata_verificata===true);
  // Due punti di raccolta prima di uno; a parita di punti, minimo tempo di accesso.
  choices.sort((x,y)=>y.count-x.count ||
    (x.access.durataMs+x.exit.durataMs)-(y.access.durataMs+y.exit.durataMs) ||
    confirmed(y)-confirmed(x) ||
    (x.access.distanzaKm+x.exit.distanzaKm)-(y.access.distanzaKm+y.exit.distanzaKm));
  for(const count of [2,1]) {
    let attempts=0;
    for(const {s,d,access,exit} of choices.filter(x=>x.count===count)) {
      if(await excluded(pool,s,d))continue;
      // Limita le richieste stradali senza bloccare la raccolta della domanda.
      if(attempts++>=8)break;
      const bus=await leg(s,d);
      if(!metrics(bus)||classePercorrenza({},bus.distanzaKm)!=='MEDIA')continue;
      if(access.distanzaKm+bus.distanzaKm+exit.distanzaKm>
         direct.distanzaKm*(1+QUALITA_PERCORRENZA.MEDIA.maxDeviazionePct/100))continue;
      return [pair(s,d,bus,access,exit,origine,destinazione)];
    }
  }
  // Nessuna coppia praticabile: richiesta indicativa sugli indirizzi, non sui centroidi.
  // Non si modifica il catalogo, ne si rende attivabile la richiesta.
  if(refA.nodo_territoriale_id===refB.nodo_territoriale_id)return [];
  return [pair(refA,refB,direct,zero,zero,origine,destinazione)];
}

export async function rileggiL2Dinamico(db,quote) {
  if(!l2DynamicEnabled()||quote?.livello_popbus!=='L2'||quote.evento_id!=null)return null;
  const original=quote.fermate_pixel_popbus;
  const wished=original?.richiesta;
  if(!valid(wished?.origine)||!valid(wished?.destinazione)||same(wished.origine,wished.destinazione))return null;
  async function read(p,w){
    if(!valid(p)||p.l2_dinamica!==true)return null;
    if(p.fermata_id==null)return reference(db,w);
    if(!validId(p.fermata_id))return null;
    return (await candidates(db,w,p.fermata_id))[0]??null;
  }
  const salita=await read(original?.salita,wished.origine),discesa=await read(original?.discesa,wished.destinazione);
  if(!salita||!discesa||same(salita,discesa)||
    salita.nodo_territoriale_id===discesa.nodo_territoriale_id||
    await excluded(db,salita,discesa))return null;
  const keys=['nome','lat','lon','fermata_id','verificata','da_confermare','nodo_territoriale_id',
    'riferimento_nodo','l2_dinamica','fermata_verificata','livello'];
  if(!['salita','discesa'].every(k=>keys.every(f=>({salita,discesa})[k][f]===original[k][f])))return null;
  return {livello:'L2',l2_dinamica:true,salita,discesa,richiesta:wished};
}
