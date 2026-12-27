// L3: raccolta di domanda regionale quando non esistono coppie utilizzabili.
// Usa i flag generali gia attivi di domanda Puglia; POPBUS_L3_DYNAMIC_DEMAND=0 blocca il fallback.
// Riferimenti, non fermate operative; nessuna deviazione inventata.
import { readFileSync } from 'node:fs';
import { classePercorrenza } from '../popbus/v2/model.js';
let boundary;
const region=()=>boundary??=readFileSync(new URL('./puglia.geojson',import.meta.url),'utf8');
const valid=p=>Number.isFinite(p?.lat)&&Number.isFinite(p?.lon)&&Math.abs(p.lat)<=90&&Math.abs(p.lon)<=180&&(p.lat!==0||p.lon!==0);
const same=(a,b)=>a.lat===b.lat&&a.lon===b.lon;
export const l3DemandEnabled=()=>process.env.POPBUS_L3_DYNAMIC_DEMAND!=='0'&&process.env.POPBUS_LIVELLI_V3==='1'&&process.env.POPBUS_PUNTI_PROVVISORI==='1'&&process.env.POPBUS_PUGLIA_DOMANDA==='1'&&!process.env.POPBUS_L1_PAIRS?.trim();
const nodeSql=`WITH p AS (SELECT ST_SetSRID(ST_Point($1,$2),4326) geom,ST_SetSRID(ST_GeomFromGeoJSON($3::text),4326) region), area AS (SELECT geom,region FROM p WHERE ST_Covers(region,geom))
 SELECT n.id nodo,n.nome FROM area p CROSS JOIN public.nodi_territoriali n
 WHERE (n.attivo OR n.codice_istat_comune ~ '^(071|072|073|074|075|110)[0-9]{3}$')
 AND n.evento_id IS NULL AND n.posizione IS NOT NULL AND NOT ST_IsEmpty(n.posizione::geometry)
 AND (ST_X(n.posizione::geometry)<>0 OR ST_Y(n.posizione::geometry)<>0)
 AND n.nome !~* '^[[:space:]]*(\\[TEST PIXEL\\]|TEST PIXEL)'
 AND ST_Covers(p.region,n.posizione::geometry)
 ORDER BY ST_Distance(p.geom::geography,n.posizione::geography),n.id LIMIT 1`;
async function reference(db,p){const {rows}=await db.query(nodeSql,[p.lon,p.lat,region()]);const n=rows.length===1?rows[0]:null;if(!n||!/^[1-9]\d*$/.test(String(n.nodo))||!Number.isSafeInteger(Number(n.nodo)))return null;return {nome:String(n.nome??'Località').trim()+' - zona indicativa L3, fermata da definire',lat:p.lat,lon:p.lon,nodo_territoriale_id:String(n.nodo),fermata_id:null,verificata:false,da_confermare:true,livello:'L3',riferimento_nodo:true,l3_dinamica:true};}
async function refs(db,origine,destinazione){if(!valid(origine)||!valid(destinazione)||same(origine,destinazione))return null;const [salita,discesa]=await Promise.all([reference(db,origine),reference(db,destinazione)]);if(!salita||!discesa||salita.nodo_territoriale_id===discesa.nodo_territoriale_id)return null;const r=await db.query("SELECT 1 FROM public.pixel_fermate_tratte WHERE livello='L3' AND stato='esclusa' AND origine_nodo_id=$1 AND destinazione_nodo_id=$2 LIMIT 1",[salita.nodo_territoriale_id,discesa.nodo_territoriale_id]);return r.rows.length?null:{salita,discesa};}
export async function cercaL3Domanda({pool,origine,destinazione,distanzaKm,durataMs,partenza,eventoId=null}){
 if(!l3DemandEnabled()||eventoId!=null||!(Date.parse(partenza)>Date.now()+6*3600000)||!Number.isFinite(distanzaKm)||distanzaKm<=0||!Number.isFinite(durataMs)||durataMs<=0||classePercorrenza({},distanzaKm)!=='LUNGA')return [];
 const pair=await refs(pool,origine,destinazione);if(!pair)return [];
 return [{...pair,livello:'L3',l3_dinamica:true,stato_territoriale:'provvisorio',richiesta:{origine:{lat:origine.lat,lon:origine.lon},destinazione:{lat:destinazione.lat,lon:destinazione.lon}},distanza_tratta_km:distanzaKm,durata_tratta_minuti:durataMs/60000,durata_totale_minuti:durataMs/60000}];
}
export async function rileggiL3Domanda(db,quote){
 if(!l3DemandEnabled()||quote?.livello_popbus!=='L3'||quote.evento_id!=null)return null;
 const original=quote.fermate_pixel_popbus,wished=original?.richiesta;if(original?.l3_dinamica!==true||!valid(wished?.origine)||!valid(wished?.destinazione))return null;
 const resolved=await refs(db,wished.origine,wished.destinazione);if(!resolved)return null;
 if(resolved.salita.nodo_territoriale_id!==String(quote.origine_nodo_territoriale_id)||resolved.discesa.nodo_territoriale_id!==String(quote.destinazione_nodo_territoriale_id))return null;
 const keys=['nome','lat','lon','fermata_id','verificata','da_confermare','nodo_territoriale_id','riferimento_nodo','l3_dinamica','livello'];
 if(!['salita','discesa'].every(k=>keys.every(f=>resolved[k][f]===original[k]?.[f])))return null;
 return {livello:'L3',l3_dinamica:true,...resolved,richiesta:wished};
}
