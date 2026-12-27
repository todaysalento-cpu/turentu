import {stima} from './popbus.mjs'
export function viaggio(f){
 const {coord:a,coordDest:b,localitaOrigine:o,localitaDestinazione:d,start_datetime:t}=f||{}
 const n=Number(f?.posti_richiesti),ms=Date.parse(t)
 if(![a,b].every(p=>Number.isFinite(p?.lat)&&Math.abs(p.lat)<=90&&Number.isFinite(p.lon??p.lng)&&Math.abs(p.lon??p.lng)<=180)
 ||![o,d].every(x=>typeof x==='string'&&x.trim()&&x.length<=180)||o.trim()===d.trim()
 ||!Number.isInteger(n)||n<1||n>100||!Number.isFinite(ms)||ms<=Date.now()||ms>Date.now()+366*86400000) return null
 return [a.lon??a.lng,a.lat,n,new Date(ms),o.trim(),d.trim()]
}
const select=`SELECT r.mezzo,r.marca,r.modello,r.posti_totali,ST_X(r.coord::geometry) AS lon,ST_Y(r.coord::geometry) AS lat,d.start::text,d.fine::text,d.giorni_esclusi,d.inattivita FROM public.raccolta_idonei r JOIN public.disponibilita_veicolo d ON d.veicolo_id=r.mezzo
 WHERE r.attivo AND COALESCE((to_jsonb(d)->>'disponibile')::boolean,true) AND r.posti_totali >= $3 AND ST_DWithin(r.coord::geography,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,raggio_km*1000)`
export function install(app,pool,auth,admin,route,price){
 app.post('/api/raccolta/:azione',auth,async(req,res)=>{
  res.set('Cache-Control','no-store')
  const id=Number(req.user.id),op=req.params.azione,b=req.body||{},m=Number(b.mezzo)
  if(!req.is('application/json')||!Number.isSafeInteger(id)||id<1)return res.sendStatus(400)
  let db
  try{
   db=await pool.connect()
   await db.query('BEGIN')
   const q=async(sql,args=[])=>(await db.query(sql,args)).rows
   const check=(ok,status=403)=>{if(!ok)throw Object.assign(new Error(),{http:status})}
   let out=[]
   if(['flotta','imposta'].includes(op)){
    await admin(db,id,true)
    await q(`INSERT INTO public.raccolta_mezzi(mezzo,proprietario,targa) SELECT * FROM public.raccolta_flotta ON CONFLICT(mezzo) DO UPDATE SET targa=excluded.targa,attivo=false,aggiornato=now() WHERE raccolta_mezzi.targa<>excluded.targa`)
    if(op==='imposta'){
     check(Number.isSafeInteger(m)&&typeof b.attivo==='boolean',400)
     const changed=await q(`UPDATE public.raccolta_mezzi SET attivo=$2,amministratore=$3,aggiornato=now()
      WHERE mezzo=$1 AND (NOT $2 OR EXISTS(SELECT 1 FROM public.raccolta_idonei WHERE mezzo=$1)) RETURNING mezzo`,[m,b.attivo,id])
     check(changed.length,409)
    }
    out=await q(`SELECT r.mezzo,r.targa,r.attivo,i.mezzo IS NOT NULL AS idoneo FROM public.raccolta_mezzi r JOIN public.raccolta_flotta f USING(mezzo,proprietario,targa) LEFT JOIN public.raccolta_idonei i USING(mezzo) ORDER BY r.mezzo`)
   }else if(op==='ricevute'){
    out=await q(`SELECT i.origine,i.destinazione,i.partenza,i.posti,i.totale,r.targa,u.email FROM public.raccolta_interessi i
      JOIN public.raccolta_idonei r USING(mezzo) JOIN public.utente u ON u.id=i.cliente
      WHERE r.proprietario=$1 AND u.eliminato_il IS NULL AND i.partenza>now() ORDER BY i.partenza`,[id])
   }else{
    check(['cerca','invia'].includes(op),404)
    const v=viaggio(b.viaggio);check(v,400)
    check((await q("SELECT id FROM public.utente WHERE id=$1 AND tipo='cliente' AND eliminato_il IS NULL",[id])).length)
    check(b.servizio==='pop-bus',400)
    const candidates=await q(select,v.slice(0,3))
    await db.query('COMMIT');db.release();db=null
    const quotes=await stima(candidates,v,b.viaggio,route,price)
    db=await pool.connect();await db.query('BEGIN')
    if(op==='cerca')out=quotes
    else{
     check(Number.isSafeInteger(m)&&b.consenso===true,400)
     const quote=quotes.find(x=>Number(x.mezzo)===m)
     check(quote&&quote.totale===b.totale,409)
     check((await q("SELECT id FROM public.utente WHERE id=$1 AND tipo='cliente' AND eliminato_il IS NULL FOR UPDATE",[id])).length)
     await q('SELECT mezzo FROM public.raccolta_mezzi WHERE mezzo=$1 FOR UPDATE',[m])
     const current=await q(select+' AND r.mezzo=$4 FOR SHARE',[...v.slice(0,3),m])
     check(current.length===1&&JSON.stringify(current[0])===JSON.stringify(candidates.find(x=>Number(x.mezzo)===m)),409)
     check((await q("SELECT count(*)::int AS n FROM public.raccolta_interessi WHERE cliente=$1 AND inserito>now()-interval '1 hour'",[id]))[0].n<10,429)
     await q(`INSERT INTO public.raccolta_interessi(mezzo,cliente,partenza,origine,destinazione,posti,totale)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (cliente,mezzo,partenza,origine,destinazione) DO UPDATE SET posti=excluded.posti,totale=excluded.totale,inserito=now()`,[m,id,v[3],v[4],v[5],v[2],quote.totale])
     out={stato:'richiesta'}
    }
   }
   await db.query('COMMIT');res.json(out)
  }catch(e){if(db)await db.query('ROLLBACK').catch(()=>{});res.status(e.http||e.status||503).json({error:'Raccolta non disponibile'})}
  finally{db?.release()}
 })
}
