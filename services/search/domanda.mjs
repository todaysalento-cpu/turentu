import { turno } from '../../popbus.mjs'

// Only fresh, server-generated quotes have an entry. Never trust a client flag.
const fresh = new WeakMap()
const sql = `SELECT r.mezzo,r.targa,ST_Y(r.coord::geometry) AS lat_base,
 ST_X(r.coord::geometry) AS lon_base,d.start::text,d.fine::text,
 d.giorni_esclusi,d.inattivita,r.posti_totali,r.raggio_km
 FROM public.raccolta_idonei r
 JOIN public.disponibilita_veicolo d ON d.veicolo_id=r.mezzo
 WHERE r.attivo AND r.posti_totali >= $3
 AND COALESCE((to_jsonb(d)->>'disponibile')::boolean,true)
 AND ST_DWithin(r.coord::geography,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,r.raggio_km*1000)
 AND EXISTS (SELECT 1 FROM public.tariffe t WHERE t.veicolo_id=r.mezzo AND t.euro_km>0)
 ORDER BY r.mezzo`
export async function raccoltaVirtuale(db,o,when,ms,n){
 const start=+when
 if(!Number.isSafeInteger(n)||n<1||!Number.isFinite(start)||start<=Date.now()||!(ms>0))return []
 const args=[o.lon,o.lat,n]
 const {rows}=await db.query(sql,args)
 // The selected catalog stops determine the real mission and recurring shift.
 // At admission only geographical radius, active status, capacity and tariff apply.
 return rows.map(row=>[Number(row.mezzo),{...row,args}])
}
function virtual(q){
 return q?.tipo==='pop-bus'&&q.operazione==='richiesta_virtuale'&&q.is_pool===true&&
  q.veicolo_id===null&&q.corsa_id===null&&q.direttrice_id===null&&String(q.id).startsWith('virtual_pop_')
}
export function separaDomanda(results,entriesBySlot){
 for(const q of results){
  if(!virtual(q)||!Array.isArray(q.veicoli_pool_ids))continue
  const suffix='_'+String(q.classe).toLowerCase()
  if(!String(q.id).endsWith(suffix))continue
  const map=entriesBySlot.get(String(q.id).slice(0,-suffix.length))
  if(!map)continue
  const refs=q.veicoli_pool_ids.map(Number).filter(x=>map.has(x))
  if(!refs.length)continue
  q.veicoli_pool_ids=q.veicoli_pool_ids.filter(x=>!map.has(Number(x)))
  q.messaggio='Richiesta PopBus in formazione. Posto da confermare.'
  fresh.set(q,{id:q.id,rows:refs.map(x=>map.get(x)),ids:[...q.veicoli_pool_ids]})
 }
 return results
}
export async function verificaDomanda(db,quotes,checkCommercial){
 const normal=[],indices=[],result=[]
 const reject=()=>{throw Object.assign(Error('Ripeti la ricerca PopBus'),{status:409,code:'POPBUS_REQUOTE_REQUIRED'})}
 if(!Array.isArray(quotes)||!quotes.length)reject()
 for(const [i,q] of quotes.entries()){
  const entry=fresh.get(q)
  if(entry){
   if(!virtual(q)||entry.id!==q.id||JSON.stringify(q.veicoli_pool_ids)!==JSON.stringify(entry.ids))reject()
   for(const {args,from,to,...row} of entry.rows){
    const {rows}=await db.query(sql.replace(' ORDER BY r.mezzo',' AND r.mezzo=$4 FOR SHARE'),[...args,row.mezzo])
    if(rows.length!==1||JSON.stringify(rows[0])!==JSON.stringify(row)||from<=Date.now()||!turno(rows[0],from,to))reject()
   }
   // An unassigned demand never grants a vehicle ID to dispatch.
   if(!entry.ids.length){result[i]=[];continue}
  }
  indices.push(i);normal.push(q)
 }
 if(normal.length){
  const checked=await checkCommercial(db,normal)
  indices.forEach((idx,i)=>{result[idx]=checked[i]})
 }
 return result
}
