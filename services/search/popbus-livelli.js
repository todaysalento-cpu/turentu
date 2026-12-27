import { nodiDomanda } from './popbus-nodi-domanda.js';
import { cercaL3Domanda, l3DemandEnabled } from './popbus-l3-demand.service.js';
import { cercaL1Domanda, l1DemandEnabled } from './popbus-l1-demand.service.js';
import { cercaEventoDomanda, eventoDemandEnabled } from './popbus-event-demand.service.js';
import { cercaL2Dinamico, l2DynamicEnabled, l2SearchRadius, L2_COLLECTION_ACCESS_MS } from './popbus-l2-dynamic.service.js';
import { classePercorrenza, QUALITA_PERCORRENZA } from '../popbus/v2/model.js';
import { getDurataDistanza } from '../../utils/maps.util.js';

export const livelloPerKm = km => ({ BASSA:'L1', MEDIA:'L2', LUNGA:'L3' })[classePercorrenza({},km)];
export const livelliAttivi = () => process.env.POPBUS_LIVELLI_V3==='1' && process.env.POPBUS_PUNTI_PROVVISORI==='1';

const point = (r,role) => ({
  ...(r.solo_nodi && {riferimento_nodo:true}),
  nome:r.solo_nodi ? r[role+'_nome']+' · '+r.livello+' · Zona indicativa, punto da definire' : r[role+'_id']==null ? r[role+'_nome'] : r[role+'_nome']+' · '+r.livello, lat:r[role+'_lat'], lon:r[role+'_lon'],
  nodo_territoriale_id:String(r[role]), fermata_id:r[role+'_id']==null?null:String(r[role+'_id']),
  verificata:r[role+'_ok'], da_confermare:!r[role+'_ok'], livello:r.livello
});
const sql=`SELECT a.livello,a.origine,b.destinazione,
 a.nome origine_nome,a.lat origine_lat,a.lon origine_lon,a.fermata_id origine_id,a.verificata origine_ok,
 b.nome destinazione_nome,b.lat destinazione_lat,b.lon destinazione_lon,b.fermata_id destinazione_id,b.verificata destinazione_ok
 FROM public.popbus_lati_livello a JOIN public.popbus_lati_livello b USING(livello,origine,destinazione)
 WHERE a.ruolo='origine' AND b.ruolo='destinazione' AND a.livello=$1
 AND a.evento_id IS NOT DISTINCT FROM $2::bigint AND b.evento_id IS NOT DISTINCT FROM $3::bigint`;

export async function cercaLivelli({pool,origine,destinazione,distanzaKm,durataMs,partenza,eventoId=null,verso='andata',ritornoConfermato,route=getDurataDistanza}) {
  const livello=livelloPerKm(distanzaKm);
  if (!(Date.parse(partenza)>Date.now()+6*3600000)) return [];
  if (!livelliAttivi() || !livello || !['andata','ritorno'].includes(verso)) return [];
  if(eventoId!=null && verso==='ritorno' && ritornoConfermato && eventoDemandEnabled()) return cercaEventoDomanda({pool,origine,destinazione,distanzaKm,durataMs,partenza,eventoId,verso,ritornoConfermato});
  const dynamic = livello==='L2' && eventoId==null && l2DynamicEnabled();
  const l1Demand = livello==='L1' && eventoId==null && l1DemandEnabled();
  const l3Demand = livello==='L3' && eventoId==null && l3DemandEnabled();
  const radius = dynamic ? l2SearchRadius(distanzaKm) : 1500;
  if (dynamic) {
    const source=route, cache=new Map();
    route=(a,b)=>{
      const key=[a.lat,a.lon,b.lat,b.lon].join(',');
      if(!cache.has(key))cache.set(key,Promise.resolve().then(()=>source(a,b)).catch(()=>null));
      return cache.get(key);
    };
  }
  const maxAccess = dynamic ? L2_COLLECTION_ACCESS_MS : 720000;
  const {rows}=await pool.query(sql+`
    AND ST_DWithin(a.punto,ST_SetSRID(ST_Point($4,$5),4326)::geography,$8::float8)
    AND ST_DWithin(b.punto,ST_SetSRID(ST_Point($6,$7),4326)::geography,$8::float8)
    ORDER BY a.verificata DESC,b.verificata DESC,
      CASE WHEN $9::boolean THEN
        ST_Distance(a.punto,ST_SetSRID(ST_Point($4,$5),4326)::geography)+
        ST_Distance(b.punto,ST_SetSRID(ST_Point($6,$7),4326)::geography) ELSE 0 END,
      a.origine,b.destinazione LIMIT 8`,
    [livello,verso==='ritorno'?eventoId:null,verso==='andata'?eventoId:null,
     origine.lon,origine.lat,destinazione.lon,destinazione.lat,radius,dynamic]);
  if (!dynamic && !l1Demand && !l3Demand && !rows.length && !process.env.POPBUS_L1_PAIRS?.trim() &&
      [origine.lon,origine.lat,destinazione.lon,destinazione.lat].every(Number.isFinite)) {
    rows.push(...await nodiDomanda(pool,livello,eventoId,verso,
      [origine.lon,origine.lat,destinazione.lon,destinazione.lat]));
  }
  const pairs=[];
  for(const r of rows){
    const salita=point(r,'origine'),discesa=point(r,'destinazione');
    const leg=async(a,b)=>{
      if(Number(a.lat)===Number(b.lat)&&Number(a.lon)===Number(b.lon)) return {distanzaKm:0,durataMs:0};
      const value=await route(a,b);
      return value?.distanzaKm>0 && value.durataMs>0 ? value : null;
    };
    const [access,bus,exit]=await Promise.all([leg(origine,salita),leg(salita,discesa),leg(discesa,destinazione)]);
    if(![access,bus,exit].every(x=>Number.isFinite(x?.distanzaKm)&&Number.isFinite(x.durataMs)&&
       x.distanzaKm>=0&&x.durataMs>=0) || bus.durataMs<=0 || livelloPerKm(bus.distanzaKm)!==livello ||
       Math.max(access.durataMs,exit.durataMs)>maxAccess ||
       access.distanzaKm+bus.distanzaKm+exit.distanzaKm>distanzaKm*(1+QUALITA_PERCORRENZA[classePercorrenza({},distanzaKm)].maxDeviazionePct/100)) continue;
    pairs.push({salita,discesa,livello,stato_territoriale:'provvisorio',distanza_tratta_km:bus.distanzaKm,
      ...(dynamic && {accesso_salita_minuti:access.durataMs/60000,accesso_discesa_minuti:exit.durataMs/60000}),
      durata_tratta_minuti:bus.durataMs/60000,durata_totale_minuti:(access.durataMs+bus.durataMs+exit.durataMs)/60000});
  }
  if(dynamic) {
    const discovered=await cercaL2Dinamico({pool,origine,destinazione,distanzaKm,durataMs,partenza,eventoId,route});
    const count=p=>Number(!!p.salita.fermata_id)+Number(!!p.discesa.fermata_id);
    const confirmed=p=>Number(p.salita.verificata===true)+Number(p.discesa.verificata===true);
    return [...pairs,...discovered].sort((a,b)=>count(b)-count(a) ||
      a.accesso_salita_minuti+a.accesso_discesa_minuti-b.accesso_salita_minuti-b.accesso_discesa_minuti ||
      confirmed(b)-confirmed(a) || a.durata_totale_minuti-b.durata_totale_minuti).slice(0,1);
  }
  if(l1Demand && !pairs.length) return cercaL1Domanda({pool,origine,destinazione,distanzaKm,durataMs,partenza,eventoId});
  if(l3Demand && !pairs.length) return cercaL3Domanda({pool,origine,destinazione,distanzaKm,durataMs,partenza,eventoId});
  if(eventoId!=null && eventoDemandEnabled() && !pairs.length) return cercaEventoDomanda({pool,origine,destinazione,distanzaKm,durataMs,partenza,eventoId,verso,ritornoConfermato});
  return pairs;
}

export async function rileggiLivello(client,livello,a,b,event,verso){
  const {rows}=await client.query(sql+' AND a.origine=$4 AND b.destinazione=$5',
    [livello,verso==='ritorno'?event:null,verso==='ritorno'?null:event,a,b]);
  return rows.length===1 ? {livello,salita:point(rows[0],'origine'),discesa:point(rows[0],'destinazione')} : null;
}

export async function rileggiDomanda(client,livello,a,b,event,verso) {
  if(process.env.POPBUS_L1_PAIRS?.trim())return null;
  const [r]=await nodiDomanda(client,livello,event,verso,null,[a,b]);
  return r ? {livello,solo_nodi:true,salita:point(r,'origine'),discesa:point(r,'destinazione')} : null;
}
