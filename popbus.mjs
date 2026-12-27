const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Rome',hourCycle:'h23',weekday:'short',hour:'2-digit',minute:'2-digit'})
function minute(value){
 if(typeof value!=='string')return NaN
 // Recurring wall-clock time, ignoring the date the schedule was entered.
 const match=/^(?:\d{4}-\d{2}-\d{2}[ T])?([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(value.trim())
 return match?Number(match[1])*60+Number(match[2]):NaN
}
export function turno(row,start,end){
 const a=minute(row.start),b=minute(row.fine)
 if(!Number.isFinite(a+b)||row.disponibile===false||!(end>start)||end-start>86400000)return false
 const ass=row.inattivita??[]
 if(!Array.isArray(ass)||ass.some(i=>!(Date.parse(i.start)<Date.parse(i.fine))||Date.parse(i.start)<end&&Date.parse(i.fine)>start))return false
 for(let t=start;t<end;t+=60000){
  const p=Object.fromEntries(fmt.formatToParts(t).map(x=>[x.type,x.value]))
  const day=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(p.weekday)
  const m=60*Number(p.hour)+Number(p.minute)
  if((row.giorni_esclusi??[]).map(Number).includes(day)||(a<=b?m<a||m>b:m<a&&m>b))return false
 }
 return true
}
export async function stima(rows,v,form,route,price){
 if(!rows.length)return []
 const point=p=>({lat:p.lat,lon:p.lon??p.lng})
 const o=point(form.coord),d=point(form.coordDest),trip=await route(o,d)
 const valid=r=>r?.distanzaKm>0&&r?.durataMs>0&&Number.isFinite(r.distanzaKm+r.durataMs)
 if(!valid(trip))return []
 const out=[]
 for(const r of rows){
  const base={lat:Number(r.lat),lon:Number(r.lon)}
  const leg=(a,b)=>a.lat===b.lat&&a.lon===b.lon?{distanzaKm:0,durataMs:0}:route(a,b).then(x=>valid(x)?x:null)
  const first=await leg(base,o),last=await leg(d,base)
  if(!first||!last)continue
  const from=+v[3]-first.durataMs,to=+v[3]+trip.durataMs+last.durataMs
  if(from<Date.now()||!turno(r,from,to))continue
  const km=trip.distanzaKm,total=km+first.distanzaKm+last.distanzaKm
  const slot={tipo:'pop-bus',is_pool:true,veicoli_pool_ids:[Number(r.mezzo)],km_utente:km,km_totali_percorso:total,km_avvicinamento:first.distanzaKm,km_riposizionamento:last.distanzaKm}
  const q=await price(slot,v[2],'pop-bus',km,total,0,'STANDARD',first.distanzaKm,last.distanzaKm)
  if(Number.isFinite(q?.prezzo)&&q.prezzo>0)out.push({mezzo:r.mezzo,marca:r.marca,modello:r.modello,posti_totali:r.posti_totali,totale:q.prezzo})
 }
 return out
}
