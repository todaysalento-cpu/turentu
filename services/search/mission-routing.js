// Per-request routing: a failed road leg is never zero.
import { verificaTurnoVeicolo } from '../popbus/v2/popbus-vehicle-availability.js';
import { turno as turnoDomanda } from '../../popbus.mjs';
function coord(lat,lon) {
  if(lat == null || lon == null || lat === '' || lon === '') return null;
  const p={lat:Number(lat),lon:Number(lon)};
  return Number.isFinite(p.lat)&&Number.isFinite(p.lon)&&Math.abs(p.lat)<=90&&Math.abs(p.lon)<=180&&(p.lat!==0||p.lon!==0)?p:null;
}
export function normalizePoint(p){return coord(p?.lat,p?.lon??p?.lng)}
const same=(a,b)=>a.lat===b.lat&&a.lon===b.lon;
export function createMissionRouting(route,{parallel=4}={}){
  const cache=new Map(),queue=[];let active=0;
  function pump(){while(active<parallel&&queue.length){active++;const work=queue.shift();work().finally(()=>{active--;pump()});}}
  return function leg(a,b){
    a=normalizePoint(a);b=normalizePoint(b);
    if(!a||!b)return Promise.resolve(null);
    if(same(a,b))return Promise.resolve({distanzaKm:0,durataMs:0});
    const key=[a.lat,a.lon,b.lat,b.lon].join(',');
    if(!cache.has(key)){cache.set(key,new Promise(resolve=>{
      queue.push(async()=>{
        try{
          const r=await route(a,b);
          if(Number.isFinite(r?.distanzaKm)&&r.distanzaKm>0&&Number.isFinite(r?.durataMs)&&r.durataMs>0) return resolve({distanzaKm:r.distanzaKm,durataMs:r.durataMs});
          const code=typeof r?.code==='string'&&/^(GEOAPIFY|GEO|GOOGLE)_[A-Z0-9_]{1,48}$/.test(r.code)?r.code:'NO_ROUTE';
          console.warn('[MISSION ROUTE] UNAVAILABLE',code);
          resolve(null);
        }catch{console.warn('[MISSION ROUTE] UNAVAILABLE','ROUTING_ERROR');resolve(null);}
      });pump();
    }));}
    return cache.get(key);
  };
}
export async function vehicleMission({disp,origine,destinazione,partenza,tratta,immediata=false,route,checkTurn=false,dedicated=false,now=Date.now()}){
  const base=coord(disp?.lat_base,disp?.lon_base);
  const position=immediata?coord(disp?.lat_live,disp?.lon_live)??base:base;
  if(!position||!base||disp?.disponibile===false||!Number.isFinite(tratta?.distanzaKm)||!(tratta.distanzaKm>0)||!Number.isFinite(tratta?.durataMs)||!(tratta.durataMs>0))return null;
  const [approach,returning]=await Promise.all([route(position,origine),route(destinazione,base)]);
  if(!approach||!returning)return null;
  const start=+partenza,from=start-approach.durataMs,to=start+tratta.durataMs+returning.durataMs;
  if(!Number.isFinite(from)||!Number.isFinite(to))return null;
  if(checkTurn){
    if(from<now)return null;
    try{if(!(dedicated?turnoDomanda(disp,from,to):verificaTurnoVeicolo(disp,from,to)))return null;}catch{return null;}
  }
  return {km_avvicinamento:approach.distanzaKm,km_riposizionamento:returning.distanzaKm,km_operativi:tratta.distanzaKm+approach.distanzaKm+returning.distanzaKm,from,to};
}
export async function poolMissions({entries,domandaIds=new Set(),origine,destinazione,partenza,tratta,immediata,route,now=Date.now()}){
  const all=await Promise.all(entries.map(async ([id,disp])=>[Number(id),await vehicleMission({disp,origine,destinazione,partenza,tratta,immediata,route,now,checkTurn:true,dedicated:domandaIds.has(Number(id))})]));
  return Object.fromEntries(all.filter(([id,m])=>Number.isSafeInteger(id)&&id>0&&m));
}
