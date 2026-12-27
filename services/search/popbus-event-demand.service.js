// Domanda PopBus per eventi: il punto evento è quello pubblicato, non una fermata operativa.
import {readFileSync} from 'node:fs';
import {classePercorrenza} from '../popbus/v2/model.js';
let boundary;
const region=()=>boundary??=readFileSync(new URL('./puglia.geojson',import.meta.url),'utf8');
const valid=p=>Number.isFinite(p?.lat)&&Number.isFinite(p?.lon)&&Math.abs(p.lat)<=90&&Math.abs(p.lon)<=180&&(p.lat!==0||p.lon!==0);
const same=(a,b)=>a.lat===b.lat&&a.lon===b.lon;
const idValid=id=>/^[1-9]\d*$/.test(String(id))&&Number.isSafeInteger(Number(id));
const tier=km=>({BASSA:'L1',MEDIA:'L2',LUNGA:'L3'})[classePercorrenza({},km)];
export const eventoDemandEnabled=()=>process.env.POPBUS_EVENT_DYNAMIC_DEMAND==='1'&&process.env.POPBUS_LIVELLI_V3==='1'&&process.env.POPBUS_PUNTI_PROVVISORI==='1'&&process.env.POPBUS_PUGLIA_DOMANDA==='1'&&!process.env.POPBUS_L1_PAIRS?.trim();
export function ritornoEventoConfermatoValido(start,quando,consenso){
 return Number.isFinite(start)&&Number.isFinite(quando)&&typeof consenso==='string'&&Date.parse(consenso)===quando&&quando>=start+30*60000&&quando<=start+24*3600000;
}
const nodeSql=`WITH p AS (SELECT ST_SetSRID(ST_Point($1,$2),4326) geom,ST_SetSRID(ST_GeomFromGeoJSON($3::text),4326) region), area AS (SELECT geom,region FROM p WHERE ST_Covers(region,geom))
 SELECT n.id nodo,n.nome FROM area p CROSS JOIN public.nodi_territoriali n
 WHERE (n.attivo OR n.codice_istat_comune ~ '^(071|072|073|074|075|110)[0-9]{3}$')
 AND n.evento_id IS NULL AND n.posizione IS NOT NULL AND NOT ST_IsEmpty(n.posizione::geometry)
 AND (ST_X(n.posizione::geometry)<>0 OR ST_Y(n.posizione::geometry)<>0)
 AND n.nome !~* '^[[:space:]]*(\\[TEST PIXEL\\]|TEST PIXEL)' AND ST_Covers(p.region,n.posizione::geometry)
 ORDER BY ST_Distance(p.geom::geography,n.posizione::geography),n.id LIMIT 1`;
const eventSql=`SELECT n.id nodo,n.nome,e.lat,e.lng,e.data_inizio,e.data_fine FROM public.eventi e JOIN public.nodi_territoriali n ON n.evento_id=e.id AND n.attivo
 WHERE e.id=$1 AND e.stato='approvato' AND e.data_inizio>now() AND e.lat IS NOT NULL AND e.lng IS NOT NULL
 AND n.posizione IS NOT NULL AND NOT ST_IsEmpty(n.posizione::geometry)
 AND ST_Equals(n.posizione::geometry,ST_SetSRID(ST_Point(e.lng::float8,e.lat::float8),4326))
 AND ST_Covers(ST_SetSRID(ST_GeomFromGeoJSON($2::text),4326),n.posizione::geometry)
 AND n.nome !~* '^[[:space:]]*(\\[TEST PIXEL\\]|TEST PIXEL)' LIMIT 2`;
const point=(p,n,livello,isEvent)=>({nome:String(n.nome??(isEvent?'Evento':'Località')).trim().slice(0,175)+' - zona indicativa '+livello+', fermata da definire',lat:p.lat,lon:p.lon,nodo_territoriale_id:String(n.nodo),fermata_id:null,verificata:false,da_confermare:true,livello,riferimento_nodo:true,evento_dinamico:true,...(isEvent&&{punto_evento:true})});
async function refs(db,{origine,destinazione,eventoId,verso,quando,durataMs,livello,ritornoConfermato}){
 if(!eventoDemandEnabled()||!valid(origine)||!valid(destinazione)||same(origine,destinazione)||!idValid(eventoId)||!['andata','ritorno'].includes(verso)||!['L1','L2','L3'].includes(livello)||!Number.isFinite(quando)||quando<=Date.now()+6*3600000||!Number.isFinite(durataMs)||durataMs<=0)return null;
 const sideEvent=verso==='ritorno'?origine:destinazione,sideOrd=verso==='ritorno'?destinazione:origine;
 const [er,or]=await Promise.all([db.query(eventSql,[eventoId,region()]),db.query(nodeSql,[sideOrd.lon,sideOrd.lat,region()])]);
 if(er.rows.length!==1||or.rows.length!==1)return null;const e=er.rows[0],n=or.rows[0];if(!idValid(e.nodo)||!idValid(n.nodo)||String(e.nodo)===String(n.nodo))return null;
 const eventCoord={lat:Number(e.lat),lon:Number(e.lng)};if(!valid(eventCoord)||!same(sideEvent,eventCoord))return null;
 const start=new Date(e.data_inizio).getTime(),end=e.data_fine==null?NaN:new Date(e.data_fine).getTime();if(!Number.isFinite(start)||start<=Date.now()||(verso==='andata'?quando+durataMs>start:Number.isFinite(end)&&end>start ? quando<end+30*60000 : !ritornoEventoConfermatoValido(start,quando,ritornoConfermato)))return null;
 const eventPoint=point(eventCoord,e,livello,true),ordinary=point(sideOrd,n,livello,false),salita=verso==='ritorno'?eventPoint:ordinary,discesa=verso==='ritorno'?ordinary:eventPoint;
 const ex=await db.query("SELECT 1 FROM public.pixel_fermate_tratte WHERE livello=$1 AND stato='esclusa' AND origine_nodo_id=$2 AND destinazione_nodo_id=$3 LIMIT 1",[livello,salita.nodo_territoriale_id,discesa.nodo_territoriale_id]);return ex.rows.length?null:{salita,discesa,...(verso==='ritorno'&&!(Number.isFinite(end)&&end>start)&&{ritorno_evento_confermato:new Date(quando).toISOString(),inizio_evento:new Date(start).toISOString()})};
}
export async function cercaEventoDomanda({pool,origine,destinazione,distanzaKm,durataMs,partenza,eventoId,verso='andata',ritornoConfermato}){
 if(!Number.isFinite(distanzaKm)||distanzaKm<=0)return [];const livello=tier(distanzaKm),quando=new Date(partenza).getTime();const p=await refs(pool,{origine,destinazione,eventoId,verso,quando,durataMs,livello,ritornoConfermato});if(!p)return [];
 const richiesta={origine:{lat:origine.lat,lon:origine.lon},destinazione:{lat:destinazione.lat,lon:destinazione.lon},evento_id:String(eventoId),evento_tratta:verso,partenza:new Date(quando).toISOString(),durataMs,distanzaKm,...(p.ritorno_evento_confermato&&{ritorno_evento_confermato:p.ritorno_evento_confermato,inizio_evento:p.inizio_evento})};
 return [{...p,livello,evento_dinamico:true,stato_territoriale:'provvisorio',richiesta,distanza_tratta_km:distanzaKm,durata_tratta_minuti:durataMs/60000,durata_totale_minuti:durataMs/60000}];
}
export async function rileggiEventoDomanda(db,quote){
 const original=quote?.fermate_pixel_popbus,w=original?.richiesta,livello=quote?.livello_popbus;if(!eventoDemandEnabled()||original?.evento_dinamico!==true||!w||String(quote.evento_id)!==String(w.evento_id)||quote.evento_tratta!==w.evento_tratta||!Number.isFinite(w.distanzaKm)||w.distanzaKm<=0||tier(w.distanzaKm)!==livello)return null;
 const p=await refs(db,{origine:w.origine,destinazione:w.destinazione,eventoId:w.evento_id,verso:w.evento_tratta,quando:Date.parse(w.partenza),durataMs:w.durataMs,livello,ritornoConfermato:w.ritorno_evento_confermato});if(!p||p.ritorno_evento_confermato!==w.ritorno_evento_confermato||p.inizio_evento!==w.inizio_evento||(w.ritorno_evento_confermato&&Date.parse(quote.start_datetime)!==Date.parse(w.partenza))||p.salita.nodo_territoriale_id!==String(quote.origine_nodo_territoriale_id)||p.discesa.nodo_territoriale_id!==String(quote.destinazione_nodo_territoriale_id))return null;
 const keys=['nome','lat','lon','fermata_id','verificata','da_confermare','nodo_territoriale_id','riferimento_nodo','evento_dinamico','punto_evento','livello'];if(!['salita','discesa'].every(k=>keys.every(f=>p[k][f]===original[k]?.[f])))return null;
 return {livello,evento_dinamico:true,...p,richiesta:w};
}
