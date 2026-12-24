import {decimalToCents} from './money.service.js';
import {releaseWallet} from './wallet-capture.service.js';
function reject(code,status=409){throw Object.assign(Error(code),{code,status});}
const id=v=>Number.isSafeInteger(Number(v))&&Number(v)>0&&/^\d+$/.test(String(v));
const money=v=>decimalToCents(String(v));
async function tx(pool,fn){
 const c=await pool.connect();let started=false,committing=false,discard=false;
 try{await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');started=true;await c.query("SET LOCAL lock_timeout='3s'");await c.query("SET LOCAL statement_timeout='20s'");
  const r=await fn(c);committing=true;const res=await c.query('COMMIT');if(res.command!=='COMMIT')reject('POPBUS_CANCEL_COMMIT_UNKNOWN',503);started=false;return r;
 }catch(e){if(started)try{await c.query('ROLLBACK')}catch{discard=true}
  if(committing){discard=true;reject('POPBUS_CANCEL_COMMIT_UNKNOWN',503)}if(['55P03','40P01','40001'].includes(e.code))reject('POPBUS_CANCEL_BUSY');throw e;
 }finally{c.release(discard)}
}
async function admin(c,adminId){if(!id(adminId))reject('POPBUS_CANCEL_ADMIN_REQUIRED',403);const a=await c.query("SELECT id FROM public.utente WHERE id=$1 AND tipo='admin' AND eliminato_il IS NULL FOR SHARE",[adminId]);if(a.rowCount!==1)reject('POPBUS_CANCEL_ADMIN_REQUIRED',403);}
async function notice(c,user,message){const x=await c.query("INSERT INTO public.notifications(user_id,type,message,seen) VALUES($1,'pending',$2,false) RETURNING id,user_id,type,message,seen,created_at",[user,message]);return x.rows[0];}
async function output(c,rideId){const a=await c.query("SELECT corsa_id,admin_id,motivo,created_at FROM public.popbus_admin_cancellations WHERE corsa_id=$1",[rideId]);if(!a.rowCount)return null;await c.query('SELECT public.popbus_admin_cancel_assert($1)',[rideId]);const r=await c.query("SELECT pagamento_id,metodo,stato,autorizzato_cents FROM public.popbus_admin_cancel_payments WHERE corsa_id=$1 ORDER BY pagamento_id",[rideId]);return {...a.rows[0],stato:r.rows.every(x=>x.stato==='released')?'completato':'rilascio_in_attesa',pagamenti:r.rows};}
export async function beginPopbusAdminCancellation(pool,{rideId,adminId,reason,allowNew=false}){
 if(!id(rideId))reject('POPBUS_CANCEL_INVALID_RIDE',400);
 return tx(pool,async c=>{await admin(c,adminId);
  const x=await c.query("SELECT *,start_datetime>clock_timestamp() AS future FROM public.corse WHERE id=$1 FOR UPDATE NOWAIT",[rideId]);
  if(x.rowCount!==1)reject('POPBUS_CANCEL_NOT_FOUND',404);const ride=x.rows[0];
  const existing=await output(c,rideId);if(existing)return {...existing,notifications:[],replay:true};
  if(!allowNew)reject('POPBUS_ADMIN_CANCELLATION_DISABLED',503);
  if(typeof reason!=='string'||reason.trim().length<5||reason.trim().length>500)reject('POPBUS_CANCEL_REASON_REQUIRED',400);
  if(ride.tipo_corsa!=='riempimento'||ride.evento_id!=null||!['prenotabile','accettata'].includes(ride.stato)||ride.future!==true)reject('POPBUS_CANCEL_RIDE_NOT_ELIGIBLE');
  const bs=(await c.query("SELECT * FROM public.prenotazioni WHERE corsa_id=$1 ORDER BY id FOR UPDATE NOWAIT",[rideId])).rows;
  const ps=(await c.query("SELECT p.* FROM public.pagamenti p WHERE p.corsa_id=$1 OR p.prenotazione_id IN (SELECT id FROM public.prenotazioni WHERE corsa_id=$1) ORDER BY p.id FOR UPDATE NOWAIT",[rideId])).rows;
  const rs=(await c.query("SELECT * FROM public.richieste_pop_bus WHERE corsa_id=$1 ORDER BY id FOR UPDATE NOWAIT",[rideId])).rows;
  if(!bs.length||bs.length!==ps.length||bs.length!==rs.length)reject('POPBUS_CANCEL_SCOPE_INCOMPLETE');
  const used=new Set(), plans=[];
  for(const b of bs){
    const p0=ps.filter(p=>String(p.prenotazione_id)===String(b.id));if(p0.length!==1)reject('POPBUS_CANCEL_PAYMENT_AMBIGUOUS');const p=p0[0];
    const wallet=p.popbus_wallet_request_id!=null;
    const cand=rs.filter(r=>wallet?String(r.id)===String(p.popbus_wallet_request_id):r.payment_intent_id===p.stripe_payment_intent);
    if(cand.length!==1||used.has(cand[0].id))reject('POPBUS_CANCEL_REQUEST_AMBIGUOUS');const r=cand[0];used.add(r.id);
    const cap=money(r.prezzo_massimo_autorizzato??r.prezzo),price=money(p.importo);
    if(String(p.corsa_id)!==String(rideId)||p.stato!=='autorizzazione'||p.tipo_corsa!=='riempimento'||p.currency!=='eur'||price<=0||price>cap||money(b.prezzo_totale)!==price||
       b.ar_group_id!=null||b.ar_tratta!=null||r.ar_group_id!=null||r.ar_vincolata===true||r.evento_id!=null||r.stato!=='convertita'||r.request_id==null||
       String(r.cliente_id)!==String(b.cliente_id))reject('POPBUS_CANCEL_PAYMENT_NOT_ELIGIBLE');
    let hold=null;
    if(wallet){if(p.stripe_payment_intent!=null)reject('POPBUS_CANCEL_WALLET_MISMATCH');
     if(r.territorio_snapshot?.livello!=='L2')reject('POPBUS_CANCEL_WALLET_MISMATCH');const h=await c.query("SELECT h.*,w.stato FROM public.popbus_wallet_hold h JOIN public.wallet_riserve w ON w.id=h.reservation_id WHERE h.richiesta_id=$1 AND h.cliente_id=$2 FOR UPDATE OF h,w NOWAIT",[r.id,b.cliente_id]);
     if(h.rowCount!==1||h.rows[0].stato!=='riservata'||Number(h.rows[0].importo_cents)!==cap||String(h.rows[0].request_token)!==String(r.request_id))reject('POPBUS_CANCEL_WALLET_MISMATCH');hold=h.rows[0];
    }else if(!/^pi_[A-Za-z0-9_]+$/.test(String(p.stripe_payment_intent)))reject('POPBUS_CANCEL_STRIPE_MISMATCH');
    plans.push({b,p,r,cap,hold,wallet});
  }
  // Acquire all owner locks in stable order before changing balances.
  for(const user of [...new Set(plans.filter(x=>x.wallet).map(x=>Number(x.b.cliente_id)))].sort((a,b)=>a-b)){const u=await c.query('SELECT id FROM public.utente WHERE id=$1 AND eliminato_il IS NULL FOR UPDATE NOWAIT',[user]);if(u.rowCount!==1)reject('POPBUS_CANCEL_WALLET_OWNER_UNAVAILABLE')}
  await c.query("INSERT INTO public.popbus_admin_cancellations(corsa_id,admin_id,motivo) VALUES($1,$2,$3)",[rideId,adminId,reason.trim()]);
  await c.query("UPDATE public.corse SET stato='annullata',posti_disponibili=0 WHERE id=$1",[rideId]);
  await c.query("UPDATE public.assegnazioni_conducenti SET stato='annullata',aggiornata_il=now() WHERE corsa_id=$1 AND stato='assegnata'",[rideId]);
  const notifications=[];
  for(const {b,p,r,cap,hold,wallet} of plans){
   await c.query("INSERT INTO public.popbus_admin_cancel_payments(pagamento_id,corsa_id,prenotazione_id,richiesta_id,cliente_id,request_token,metodo,stripe_ref,autorizzato_cents) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",[p.id,rideId,b.id,r.id,b.cliente_id,r.request_id,wallet?'wallet':'stripe',wallet?null:p.stripe_payment_intent,cap]);
   if(wallet){await releaseWallet(c,{userId:Number(b.cliente_id),reservationId:hold.reservation_id});await c.query("UPDATE public.pagamenti SET stato='annullato',updated_at=now() WHERE id=$1",[p.id]);await c.query("UPDATE public.popbus_admin_cancel_payments SET stato='released',verified_at=now() WHERE pagamento_id=$1",[p.id]);}
   notifications.push(await notice(c,b.cliente_id,wallet?'La corsa PopBus è stata annullata. Il credito Wallet è stato liberato integralmente.':'La corsa PopBus è stata annullata. Lo sblocco della preautorizzazione su carta è in verifica.'));
  }
  await c.query('SELECT public.popbus_admin_cancel_assert($1)',[rideId]);return {...await output(c,rideId),notifications,replay:false};
 });
}
export async function getPopbusAdminCancellation(pool,{rideId,adminId}){if(!id(rideId))reject('POPBUS_CANCEL_INVALID_RIDE',400);return tx(pool,async c=>{await admin(c,adminId);return output(c,rideId)});}
function validIntent(pi,j,live){return pi?.id===j.stripe_ref&&pi.livemode===live&&pi.currency==='eur'&&pi.capture_method==='manual'&&pi.amount===Number(j.autorizzato_cents)&&pi.amount_received===0&&pi.metadata?.tipo==='popbus'&&String(pi.metadata?.clienteId)===String(j.cliente_id)&&String(pi.metadata?.requestId)===String(j.request_token);}
export async function reconcilePopbusAdminCancellation(pool,{rideId,adminId,stripe,live}){
 if(!id(rideId))reject('POPBUS_CANCEL_INVALID_RIDE',400);
 const rows=await tx(pool,async c=>{await admin(c,adminId);const r=await output(c,rideId);if(!r)reject('POPBUS_CANCEL_NOT_FOUND',404);return (await c.query("SELECT * FROM public.popbus_admin_cancel_payments WHERE corsa_id=$1 AND metodo='stripe' AND stato='pending' ORDER BY pagamento_id",[rideId])).rows;});
 const notifications=[],issues=[];
 for(const j of rows){
   try{
    if(!stripe||typeof live!=='boolean')reject('POPBUS_CANCEL_STRIPE_UNAVAILABLE',503);
    let intent=await stripe.paymentIntents.retrieve(j.stripe_ref);
    if(!validIntent(intent,j,live))reject('POPBUS_CANCEL_STRIPE_IDENTITY');
    if(intent.status!=='canceled'){
     if(intent.status!=='requires_capture')reject('POPBUS_CANCEL_STRIPE_REVIEW');
     intent=await stripe.paymentIntents.cancel(j.stripe_ref,{}, {idempotencyKey:'turentu-popbus-admin-cancel-'+j.pagamento_id});
    }
    if(!validIntent(intent,j,live)||intent.status!=='canceled')reject('POPBUS_CANCEL_STRIPE_UNVERIFIED');
    const n=await tx(pool,async c=>{await admin(c,adminId);
     await c.query('SELECT id FROM public.corse WHERE id=$1 FOR UPDATE NOWAIT',[rideId]);
     const x=await c.query('SELECT * FROM public.popbus_admin_cancel_payments WHERE pagamento_id=$1 FOR UPDATE NOWAIT',[j.pagamento_id]);
     if(x.rowCount!==1||x.rows[0].stripe_ref!==j.stripe_ref)reject('POPBUS_CANCEL_JOB_MISMATCH');
     if(x.rows[0].stato==='released')return null;
     const p=await c.query("UPDATE public.pagamenti SET stato='annullato',updated_at=now() WHERE id=$1 AND stato='autorizzazione' RETURNING id",[j.pagamento_id]);
     if(p.rowCount!==1)reject('POPBUS_CANCEL_PAYMENT_STATE');
     await c.query("UPDATE public.popbus_admin_cancel_payments SET stato='released',verified_at=now() WHERE pagamento_id=$1",[j.pagamento_id]);
     await c.query('SELECT public.popbus_admin_cancel_assert($1)',[rideId]);
     return notice(c,j.cliente_id,'La preautorizzazione della corsa PopBus annullata è stata annullata integralmente. I tempi di disponibilità dipendono dalla banca.');
    });if(n)notifications.push(n);
   }catch(e){issues.push({pagamento_id:j.pagamento_id,code:e.code?.startsWith('POPBUS_CANCEL_')?e.code:'POPBUS_CANCEL_RETRY_REQUIRED'});}
 }
 const status=await getPopbusAdminCancellation(pool,{rideId,adminId});return {...status,issues,notifications};
}
