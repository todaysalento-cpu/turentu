import { operationalTestEnabled, operationalMode, accountMatchesMode, assertSessionMode } from './wallet-extended-mode.service.js';
import {randomUUID} from 'node:crypto';
import {lockWalletUser,getWalletBalance} from './wallet-balance.service.js';
import {captureWallet,releaseWallet} from './wallet-capture.service.js';
import {captureArWalletTx} from './ar-wallet-payment.service.js';
import {centsToDecimal,decimalToCents} from './money.service.js';
import {transitionArGroup} from '../booking/ar-coordinator.service.js';
import {runTransactionWithRetry} from './transaction-retry.service.js';

export function walletOperationalTestEnabled(){
 return operationalTestEnabled();
}
export function failOperational(code,status=409){throw Object.assign(Error(code),{code,status});}
export const walletOperationalEnabled=()=>operationalMode()!==null;
const demand=()=>{if(!walletOperationalEnabled())failOperational('WALLET_EXTENDED_OPERATIONAL_DISABLED',503);};
const amount=v=>decimalToCents(String(v));
const integer=v=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<=0)failOperational('WALLET_EXTENDED_ID_INVALID');return n;};
export const isExtendedWalletReference=ref=>typeof ref==='string'&&/^wext:[0-9a-f-]{36}$/i.test(ref);
const address=(p,fallback)=>String(p?.nome??p?.indirizzo??p?.description??fallback).slice(0,250);
const quoteFor=(row,leg)=>{const q=row.tratte.find(x=>x.ar_tratta===leg);if(!q)failOperational('WALLET_EXTENDED_QUOTE_LEG_MISSING');return q;};
export async function assertOperationalAccount(client,userId){
 demand();
 const r=await client.query('SELECT ambiente_operativo,eliminato_il FROM public.utente WHERE id=$1 FOR UPDATE NOWAIT',[userId]);
 if(r.rowCount!==1||!accountMatchesMode(r.rows[0],operationalMode()))failOperational(operationalMode()==='TEST'?'WALLET_EXTENDED_SYNTHETIC_ACCOUNT_REQUIRED':'WALLET_EXTENDED_COMMERCIAL_ACCOUNT_REQUIRED',403);
}
export async function materializeWalletRequestsTx(client,row){
 demand();if(!row.operativa)failOperational('WALLET_EXTENDED_STAGE_ONLY');
 assertSessionMode(row);await assertOperationalAccount(client,Number(row.cliente_id));
 for(const q of row.tratte){
  const token=randomUUID(),ref='wext:'+token;
  let p=null,r=null;
  if(row.tipo==='popbus'){
   const pixel=q.pixel, pair=pixel?.fermate_catalogo;
   if(!row.ar||pixel?.livello_popbus!=='L2'||!pair||q.deadline==null||!Number.isInteger(q.deadlineHours))failOperational('WALLET_EXTENDED_POPBUS_SCOPE');
   const result=await client.query(`INSERT INTO public.richieste_pop_bus
    (cliente_id,origine,destinazione,start_datetime,posti_richiesti,stato,start_node_id,end_node_id,classe,origine_address,destinazione_address,prezzo,payment_intent_id,request_id,origine_nodo_territoriale_id,destinazione_nodo_territoriale_id,origine_fermata_id,destinazione_fermata_id,scadenza_conferma_ore,conferma_entro,prezzo_massimo_autorizzato,ar_group_id,ar_tratta,ar_vincolata,origine_richiesta,stato_territoriale,territorio_snapshot,evento_id)
    VALUES($1,ST_SetSRID(ST_MakePoint($2,$3),4326),ST_SetSRID(ST_MakePoint($4,$5),4326),$6,$7,'in_attesa',$8,$9,$10,$11,$12,$13,$14,$15,$8,$9,$16,$17,$18,$19,$20,$21,$22,true,$23::jsonb,$24,$25::jsonb,NULL) RETURNING id`,
    [row.cliente_id,q.pickup.lon,q.pickup.lat,q.dropoff.lon,q.dropoff.lat,q.when,q.count,pixel.origine_nodo_territoriale_id,pixel.destinazione_nodo_territoriale_id,q.classe??'STANDARD',address(pair.salita,'Partenza'),address(pair.discesa,'Destinazione'),centsToDecimal(q.prezzo_cents),ref,token,pixel.origine_fermata_id,pixel.destinazione_fermata_id,q.deadlineHours,q.deadline,centsToDecimal(q.massimo_cents),row.id,q.ar_tratta,JSON.stringify(q.richiestaOrigine),pixel.stato_territoriale??'provvisorio',JSON.stringify(pair)]);
   r=result.rows[0]?.id;
  }else{
   const result=await client.query(`INSERT INTO public.pending
    (veicolo_id,cliente_id,start_datetime,posti_richiesti,tipo_corsa,prezzo,distanza,durata,expires_at,origine,destinazione,stato,payment_intent_id,request_id,origine_address,destinazione_address,corsa_id,start_offset,end_offset,start_index_polyline,end_index_polyline,tratta_id,prezzo_riempimento_concordato,base_condivisa_riempimento,percentuale_condivisa_riempimento,ar_group_id,ar_tratta,ar_vincolata)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::numeric*interval '1 minute',$9,ST_SetSRID(ST_MakePoint($10,$11),4326),ST_SetSRID(ST_MakePoint($12,$13),4326),'pending',$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29) RETURNING id`,
    [integer(q.veicoloId),row.cliente_id,q.when,q.count,row.tipo,centsToDecimal(q.prezzo_cents),q.distanzaKm,q.durataMinuti,row.expires_at,q.pickup.lon,q.pickup.lat,q.dropoff.lon,q.dropoff.lat,ref,token,address(q.richiestaOrigine,'Partenza'),address(q.richiestaDestinazione,'Destinazione'),q.corsaId,q.startOffset,q.endOffset,q.startIndex,q.endIndex,q.trattaId,row.tipo==='privata',q.baseCondivisa??null,q.percentualeCondivisa??null,row.ar?row.id:null,row.ar?q.ar_tratta:null,row.ar]);
   p=result.rows[0]?.id;
  }
  if(!(p||r))failOperational('WALLET_EXTENDED_REQUEST_NOT_CREATED');
  await client.query('INSERT INTO public.wallet_extended_legs(checkout_id,ar_tratta,request_token,pending_id,popbus_id) VALUES($1,$2,$3,$4,$5)',[row.id,q.ar_tratta,token,p,r]);
 }
 if(row.ar)await transitionArGroup(client,row.id,'autorizzato','in_attesa',Number(row.cliente_id));
}
export async function getOperationalLegs(client,row){
 const x=await client.query('SELECT l.*,pr.corsa_id,c.stato AS corsa_stato FROM public.wallet_extended_legs l LEFT JOIN public.prenotazioni pr ON pr.id=l.booking_id LEFT JOIN public.corse c ON c.id=pr.corsa_id WHERE l.checkout_id=$1 ORDER BY l.ar_tratta',[row.id]);
 return x.rows;
}
// Dissolve the entire unconverted offer-component (including linked A/R offers).
// Never release other wallets or cancel other clients: return their requests to formation.
async function dissolveUnconfirmedOffers(client,requestIds){
 if(!requestIds.length)return;
 const scope=await client.query(`WITH RECURSIVE affected(id) AS (
  SELECT DISTINCT ar.attivazione_id FROM public.popbus_attivazione_richieste ar WHERE ar.attiva AND ar.richiesta_id=ANY($1::bigint[])
  UNION
  SELECT a2.attivazione_id FROM affected a JOIN public.popbus_attivazione_richieste a1 ON a1.attivazione_id=a.id AND a1.attiva
  JOIN public.richieste_pop_bus r1 ON r1.id=a1.richiesta_id AND r1.ar_group_id IS NOT NULL
  JOIN public.richieste_pop_bus r2 ON r2.ar_group_id=r1.ar_group_id
  JOIN public.popbus_attivazione_richieste a2 ON a2.richiesta_id=r2.id AND a2.attiva
 ) SELECT id FROM affected ORDER BY id LIMIT 101`,[requestIds]);
 const ids=scope.rows.map(x=>Number(x.id));if(!ids.length)return;if(ids.length>100)failOperational('WALLET_EXTENDED_POPBUS_SCOPE_TOO_LARGE');
 const acts=await client.query('SELECT id,stato,corsa_id FROM public.popbus_attivazioni WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE NOWAIT',[ids]);
 if(acts.rowCount!==ids.length||acts.rows.some(a=>a.stato!=='in_attesa_autista'||a.corsa_id!=null))failOperational('WALLET_EXTENDED_POPBUS_CANCEL_RECONCILIATION');
 const requests=await client.query(`SELECT DISTINCT r.id FROM public.richieste_pop_bus r JOIN public.popbus_attivazione_richieste l ON l.richiesta_id=r.id AND l.attiva WHERE l.attivazione_id=ANY($1::bigint[]) ORDER BY r.id`,[ids]);
 const requestScope=requests.rows.map(r=>Number(r.id));if(requestScope.length>300)failOperational('WALLET_EXTENDED_POPBUS_SCOPE_TOO_LARGE');
 const locked=await client.query('SELECT id,stato,corsa_id FROM public.richieste_pop_bus WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE NOWAIT',[requestScope]);
 if(locked.rowCount!==requestScope.length||locked.rows.some(r=>r.corsa_id!=null||!['in_attesa','in_lavorazione'].includes(r.stato)))failOperational('WALLET_EXTENDED_POPBUS_CANCEL_RECONCILIATION');
 const accepted=await client.query("SELECT 1 FROM public.popbus_ar_accettazioni WHERE attivazione_id=ANY($1::bigint[]) AND stato='confermata' LIMIT 1",[ids]);if(accepted.rowCount)failOperational('WALLET_EXTENDED_POPBUS_CANCEL_RECONCILIATION');
 await client.query("UPDATE public.popbus_ar_accettazioni SET stato='rilasciata' WHERE attivazione_id=ANY($1::bigint[]) AND stato='provvisoria'",[ids]);
 await client.query("UPDATE public.offerte_autisti SET stato='scaduta' WHERE attivazione_id=ANY($1::bigint[]) AND stato='inviata'",[ids]);
 await client.query('UPDATE public.popbus_attivazione_richieste SET attiva=false WHERE attivazione_id=ANY($1::bigint[]) AND attiva',[ids]);
 await client.query("UPDATE public.richieste_pop_bus SET stato='in_attesa' WHERE id=ANY($1::bigint[]) AND stato='in_lavorazione' AND corsa_id IS NULL",[requestScope]);
 const change=await client.query("UPDATE public.popbus_attivazioni SET stato='scaduta' WHERE id=ANY($1::bigint[]) AND stato='in_attesa_autista' AND corsa_id IS NULL RETURNING id",[ids]);if(change.rowCount!==ids.length)failOperational('WALLET_EXTENDED_POPBUS_CANCEL_RECONCILIATION');
}
export async function cancelOperationalRequestsTx(client,row){
 const legs=await getOperationalLegs(client,row);if(legs.some(l=>l.booking_id!=null))failOperational('WALLET_EXTENDED_CONFIRMED_ADMIN_ONLY');
 if(row.tipo==='popbus')await dissolveUnconfirmedOffers(client,legs.map(l=>Number(l.popbus_id)));
 for(const l of legs){
  if(l.pending_id){const q=await client.query("UPDATE public.pending SET stato='rifiutata' WHERE id=$1 AND stato='pending' RETURNING id",[l.pending_id]);if(q.rowCount!==1)failOperational('WALLET_EXTENDED_PENDING_CANCEL_CONFLICT');}
  else{
   // Do not cancel a request already in the formation/offer lifecycle; that
   // requires the coordinated PopBus cancellation mechanism.
   const q=await client.query("UPDATE public.richieste_pop_bus SET stato='annullata',stato_territoriale='scaduto' WHERE id=$1 AND stato='in_attesa' AND corsa_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.popbus_attivazione_richieste WHERE richiesta_id=$1 AND attiva) RETURNING id",[l.popbus_id]);if(q.rowCount!==1)failOperational('WALLET_EXTENDED_POPBUS_CANCEL_RECONCILIATION');
  }
 }
}
async function lockSession(client,id,userId){
 await lockWalletUser(client,userId);
 const r=await client.query('SELECT * FROM public.wallet_checkout_extended WHERE id=$1 AND cliente_id=$2 AND operativa FOR UPDATE NOWAIT',[id,userId]);
 if(r.rowCount!==1)failOperational('WALLET_EXTENDED_SESSION_NOT_FOUND');
 assertSessionMode(r.rows[0]);return r.rows[0];
}
function verifyAmount(row,leg,raw){
 const q=quoteFor(row,leg);const cents=amount(raw);
 if(cents<=0||cents>q.massimo_cents||(row.tipo==='privata'&&cents!==q.prezzo_cents)||(row.tipo==='popbus'&&cents<q.prezzo_cents))failOperational('WALLET_EXTENDED_QUOTE_BOUND_EXCEEDED');
 return cents;
}
async function authorization(client,row,leg,raw){
 if(!row.operativa||row.stato!=='riservata')failOperational('WALLET_EXTENDED_RESERVATION_CLOSED');
 const cents=verifyAmount(row,leg,raw);
 const r=await client.query('SELECT stato,importo_cents FROM public.wallet_riserve WHERE id=$1 AND utente_id=$2 FOR UPDATE NOWAIT',[row.riserva_id,row.cliente_id]);
 if(r.rowCount!==1||r.rows[0].stato!=='riservata'||Number(r.rows[0].importo_cents)!==Number(row.importo_cents))failOperational('WALLET_EXTENDED_RESERVATION_INVALID');
 const b=await getWalletBalance(client,Number(row.cliente_id));
 if(b.overdrawn||b.reservedCents<Number(row.importo_cents))failOperational('WALLET_EXTENDED_COVERAGE_INVALID');
 return cents;
}
export async function inspectExtendedPopbusAuthorizationTx(client,request,raw){
 demand();
 if(!request.ar_vincolata||!request.ar_group_id||!isExtendedWalletReference(request.payment_intent_id))failOperational('WALLET_EXTENDED_POPBUS_SCOPE');
 const row=await lockSession(client,request.ar_group_id,Number(request.cliente_id));
 const l=await client.query('SELECT * FROM public.wallet_extended_legs WHERE checkout_id=$1 AND popbus_id=$2 AND ar_tratta=$3 AND request_token=$4 FOR UPDATE NOWAIT',[row.id,request.id,request.ar_tratta,request.request_id]);
 if(row.tipo!=='popbus'||l.rowCount!==1||Date.parse(row.expires_at)<=Date.now()||l.rows[0].booking_id!=null)failOperational('WALLET_EXTENDED_POPBUS_INVALID');
 return authorization(client,row,request.ar_tratta,raw);
}
export async function bindExtendedPopbusBookingTx(client,request,bookingId,raw){
 await inspectExtendedPopbusAuthorizationTx(client,request,raw);
 const owner=await client.query('SELECT v.driver_id FROM public.prenotazioni pr JOIN public.corse c ON c.id=pr.corsa_id JOIN public.veicolo v ON v.id=c.veicolo_id WHERE pr.id=$1 AND pr.cliente_id=$2 FOR SHARE OF v',[bookingId,request.cliente_id]);
 if(owner.rowCount!==1)failOperational('WALLET_EXTENDED_POPBUS_DRIVER_MISSING');
 const r=await client.query('UPDATE public.wallet_extended_legs SET booking_id=$2,operator_id=$3,accepted_at=now() WHERE popbus_id=$1 AND booking_id IS NULL AND operator_id IS NULL RETURNING checkout_id',[request.id,bookingId,owner.rows[0].driver_id]);
 if(r.rowCount!==1)failOperational('WALLET_EXTENDED_POPBUS_BOOKING_CONFLICT');
}
export async function inspectExtendedBookingQuoteTx(client,bookingId,corsaId,proposedCents){
 demand();
 const lookup=await client.query('SELECT w.id,w.cliente_id,l.ar_tratta FROM public.wallet_extended_legs l JOIN public.wallet_checkout_extended w ON w.id=l.checkout_id WHERE l.booking_id=$1',[bookingId]);
 if(!lookup.rowCount)return false;
 const a=lookup.rows[0], row=await lockSession(client,a.id,Number(a.cliente_id));
 const b=await client.query('SELECT id FROM public.prenotazioni WHERE id=$1 AND corsa_id=$2 FOR UPDATE NOWAIT',[bookingId,corsaId]);
 if(b.rowCount!==1)failOperational('WALLET_EXTENDED_BOOKING_MISMATCH');
 await authorization(client,row,a.ar_tratta,centsToDecimal(proposedCents));
 return true;
}
export async function settleExtendedCheckoutTx(client,id,userId){
 demand();
 const row=await lockSession(client,id,userId);
 if(row.stato==='catturata'){await client.query('SELECT public.wallet_extended_assert($1)',[id]);return {captured:true,replay:true,checkoutId:id};}
 if(row.stato!=='riservata')failOperational('WALLET_EXTENDED_RESERVATION_CLOSED');
 const legs=await getOperationalLegs(client,row);
 if(legs.length!==row.tratte.length||legs.some(l=>l.booking_id==null))failOperational('WALLET_EXTENDED_NOT_CONFIRMED');
 // NOWAIT avoids inversion with start/end holding a ride row first.
 const rideIds=[...new Set(legs.map(l=>integer(l.corsa_id)))].sort((a,b)=>a-b);
 if(rideIds.length!==legs.length)failOperational('WALLET_EXTENDED_DUPLICATE_RIDE');
 for(const rideId of rideIds)await client.query('SELECT id FROM public.corse WHERE id=$1 FOR UPDATE NOWAIT',[rideId]);
 await client.query('SELECT public.wallet_extended_assert($1)',[id]);
 const plans=[];
 for(const l of legs){
  const b=await client.query('SELECT pr.prezzo_totale,c.stato FROM public.prenotazioni pr JOIN public.corse c ON c.id=pr.corsa_id WHERE pr.id=$1 FOR UPDATE OF pr NOWAIT',[l.booking_id]);
  if(b.rowCount!==1)failOperational('WALLET_EXTENDED_BOOKING_MISSING');
  if(b.rows[0].stato!=='completata')return {captured:false,waiting:true,checkoutId:id};
  const cents=await authorization(client,row,l.ar_tratta,b.rows[0].prezzo_totale);
  const commission=Number((BigInt(cents)*1500n+5000n)/10000n);
  plans.push({leg:l.ar_tratta,cents,commission,driver:cents-commission});
 }
 const total=plans.reduce((n,x)=>n+x.cents,0);if(!Number.isSafeInteger(total)||total>Number(row.importo_cents))failOperational('WALLET_EXTENDED_CAPTURE_OVERFLOW');
 if(row.ar)await captureArWalletTx(client,{userId,groupId:id,amountCents:total});
 else await captureWallet(client,{userId,reservationId:row.riserva_id,amountCents:total});
 for(const p of plans)await client.query('UPDATE public.wallet_extended_legs SET catturato_cents=$3,commissione_cents=$4,autista_cents=$5 WHERE checkout_id=$1 AND ar_tratta=$2',[id,p.leg,p.cents,p.commission,p.driver]);
 const u=await client.query("UPDATE public.wallet_checkout_extended SET stato='catturata',closed_at=now() WHERE id=$1 AND stato='riservata' RETURNING id",[id]);
 if(u.rowCount!==1)failOperational('WALLET_EXTENDED_CAPTURE_TRANSITION');
 await client.query('SELECT public.wallet_extended_assert($1)',[id]);return {captured:true,checkoutId:id,totalCents:total,releasedCents:Number(row.importo_cents)-total,legs:plans};
}
export async function reconcileExtendedWallet(pool){
 if(!walletOperationalEnabled())return {enabled:false,captured:0,pending:0};
 const {rows}=await pool.query(`SELECT DISTINCT w.id,w.cliente_id FROM public.wallet_checkout_extended w JOIN public.wallet_extended_legs l ON l.checkout_id=w.id JOIN public.prenotazioni pr ON pr.id=l.booking_id JOIN public.corse c ON c.id=pr.corsa_id WHERE w.operativa AND w.stato='riservata' AND COALESCE(to_jsonb(w)->>'ambiente_checkout','TEST')=$1 AND c.stato='completata' AND NOT EXISTS(SELECT 1 FROM public.wallet_extended_legs other LEFT JOIN public.prenotazioni pp ON pp.id=other.booking_id LEFT JOIN public.corse cc ON cc.id=pp.corsa_id WHERE other.checkout_id=w.id AND cc.stato IS DISTINCT FROM 'completata') ORDER BY w.id LIMIT 100`,[operationalMode()]);
 let captured=0,pending=0;const failures=[];
 for(const r of rows){try{const x=await runTransactionWithRetry(pool,c=>settleExtendedCheckoutTx(c,r.id,Number(r.cliente_id)));if(x.captured)captured++;else pending++;}catch(e){failures.push({id:r.id,code:e.code??e.message});}}
 return {enabled:true,captured,pending,failures};
}


// Admin-only, atomic whole-checkout pre-departure cancellation. Shared rides
// containing unrelated bookings and journeys already partly executed need a
// separate policy: never release the whole authorization in those cases.
export async function adminCancelExtendedConfirmed(pool,{checkoutId,adminId,reason}){
 demand();
 adminId=integer(adminId);
 if(typeof checkoutId!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(checkoutId))failOperational('WALLET_EXTENDED_CHECKOUT_INVALID',400);
 if(typeof reason!=='string'||reason.trim().length<5||reason.trim().length>500)failOperational('WALLET_EXTENDED_CANCEL_REASON_REQUIRED',400);
 return runTransactionWithRetry(pool,async c=>{
   const admin=await c.query("SELECT id FROM public.utente WHERE id=$1 AND tipo='admin' AND eliminato_il IS NULL FOR SHARE",[adminId]);if(admin.rowCount!==1)failOperational('WALLET_EXTENDED_ADMIN_REQUIRED',403);
   // Match the physical worker lock order before any wallet and ride locks.
   await c.query('SELECT pg_advisory_xact_lock(734021,1)');
   const owner=await c.query('SELECT cliente_id FROM public.wallet_checkout_extended WHERE id=$1 AND operativa',[checkoutId]);if(owner.rowCount!==1)failOperational('WALLET_EXTENDED_SESSION_NOT_FOUND',404);
   const userId=Number(owner.rows[0].cliente_id),row=await lockSession(c,checkoutId,userId);
   await assertOperationalAccount(c,userId);
   const old=await c.query('SELECT admin_id,motivo,created_at,modo,tratte_annullate FROM public.wallet_extended_admin_cancellations WHERE checkout_id=$1',[checkoutId]);
   if(old.rowCount){await c.query('SELECT public.wallet_extended_assert($1)',[checkoutId]);const partial=old.rows[0].modo==='parziale';const total=await c.query('SELECT coalesce(sum(catturato_cents),0) AS total FROM public.wallet_extended_legs WHERE checkout_id=$1',[checkoutId]);return {checkoutId,stato:partial?'parziale_contabilizzato':'credito_rilasciato',replay:true,creditoRiservato:false,confermata:false,pagatoConWallet:partial,addebitoCents:Number(total.rows[0].total),rilasciatoCents:Number(row.importo_cents)-Number(total.rows[0].total),saldoDisponibile:(await getWalletBalance(c,userId)).availableCents/100};}
   if(row.stato!=='riservata')failOperational('WALLET_EXTENDED_CANCEL_NOT_ELIGIBLE');
   const legs=await getOperationalLegs(c,row);if(legs.length!==row.tratte.length||legs.some(l=>l.booking_id==null))failOperational('WALLET_EXTENDED_NOT_CONFIRMED');
   const ids=[...new Set(legs.map(l=>integer(l.corsa_id)))].sort((a,b)=>a-b);if(ids.length!==legs.length)failOperational('WALLET_EXTENDED_DUPLICATE_RIDE');
   const cancelIds=[],completed=[],sharedPlans=[];
   for(const rideId of ids){
      const rides=await c.query('SELECT id,stato,start_datetime>clock_timestamp() AS future FROM public.corse WHERE id=$1 FOR UPDATE NOWAIT',[rideId]);
      if(rides.rowCount!==1)failOperational('WALLET_EXTENDED_CANCEL_RACE');
      const own=legs.find(l=>Number(l.corsa_id)===rideId);
      if(rides.rows[0].stato==='completata'){
        if(!row.ar||own.ar_tratta!=='andata')failOperational('WALLET_EXTENDED_PARTIAL_TRIP_ADMIN_POLICY_REQUIRED');
        const b=await c.query('SELECT prezzo_totale FROM public.prenotazioni WHERE id=$1 AND corsa_id=$2 FOR UPDATE NOWAIT',[own.booking_id,rideId]);
        if(b.rowCount!==1)failOperational('WALLET_EXTENDED_BOOKING_MISSING');
        completed.push({leg:own.ar_tratta,cents:await authorization(c,row,own.ar_tratta,b.rows[0].prezzo_totale)});
        continue;
      }
      if(!['prenotabile','accettata'].includes(rides.rows[0].stato)||rides.rows[0].future!==true)failOperational('WALLET_EXTENDED_PARTIAL_TRIP_ADMIN_POLICY_REQUIRED');
      cancelIds.push(rideId);
      const books=await c.query('SELECT p.id,p.prezzo_totale, EXISTS(SELECT 1 FROM public.wallet_extended_shared_cancellations s WHERE s.booking_id=p.id) AS annullata FROM public.prenotazioni p WHERE p.corsa_id=$1 ORDER BY p.id FOR UPDATE OF p NOWAIT',[rideId]);
      const ownBook=books.rows.find(b=>Number(b.id)===Number(own.booking_id)&&!b.annullata);
      if(!ownBook)failOperational('WALLET_EXTENDED_BOOKING_MISSING');
      if(books.rows.some(b=>Number(b.id)!==Number(own.booking_id)&&!b.annullata)){
        if(!['condivisa','popbus'].includes(row.tipo))failOperational('WALLET_EXTENDED_SHARED_REPRICING_ADMIN_POLICY_REQUIRED');
        const cents=await authorization(c,row,own.ar_tratta,ownBook.prezzo_totale);
        const commission=Number((BigInt(cents)*1500n+5000n)/10000n);
        sharedPlans.push({rideId,bookingId:Number(own.booking_id),operatorId:Number(own.operator_id),cents,commission,compensation:cents-commission});
      }
   }
   const partial=completed.length===1;
   if(!cancelIds.length||completed.length>1||cancelIds.length+completed.length!==ids.length||(partial&&(!row.ar||cancelIds.length!==1)))failOperational('WALLET_EXTENDED_PARTIAL_TRIP_ADMIN_POLICY_REQUIRED');
   const canceledLegs=legs.filter(l=>cancelIds.includes(Number(l.corsa_id))).map(l=>l.ar_tratta);
   if(partial&&(canceledLegs.length!==1||canceledLegs[0]!=='ritorno'))failOperational('WALLET_EXTENDED_PARTIAL_TRIP_ADMIN_POLICY_REQUIRED');
   await c.query('SELECT public.wallet_extended_assert($1)',[checkoutId]);
   await c.query('INSERT INTO public.wallet_extended_admin_cancellations(checkout_id,admin_id,motivo,modo,tratte_annullate) VALUES($1,$2,$3,$4,$5)',[checkoutId,adminId,reason.trim(),partial?'parziale':'integrale',canceledLegs]);
   for(const rideId of cancelIds){
      const shared=sharedPlans.find(p=>p.rideId===rideId);
      if(shared){
        const freeze=await c.query("UPDATE public.corse SET wallet_extended_frozen=true WHERE id=$1 AND stato IN ('prenotabile','accettata') AND start_datetime>clock_timestamp() RETURNING id",[rideId]);if(freeze.rowCount!==1)failOperational('WALLET_EXTENDED_CANCEL_RACE');
        await c.query('INSERT INTO public.wallet_extended_shared_cancellations(booking_id,checkout_id,corsa_id,operatore_id,quota_cents,commissione_cents,compensazione_cents) VALUES($1,$2,$3,$4,$5,$6,$7)',[shared.bookingId,checkoutId,rideId,shared.operatorId,shared.cents,shared.commission,shared.compensation]);
        continue;
      }
      const changed=await c.query("UPDATE public.corse SET stato='annullata',posti_disponibili=0 WHERE id=$1 AND stato IN ('prenotabile','accettata') AND start_datetime>clock_timestamp() RETURNING id",[rideId]);if(changed.rowCount!==1)failOperational('WALLET_EXTENDED_CANCEL_RACE');
      await c.query("UPDATE public.assegnazioni_conducenti SET stato='annullata',aggiornata_il=now() WHERE stato='assegnata' AND (corsa_id=$1 OR attivazione_id IN(SELECT id FROM public.popbus_attivazioni WHERE corsa_id=$1))",[rideId]);
      if(row.tipo==='popbus'){
        const acts=await c.query("SELECT id,direttrice_id FROM public.popbus_attivazioni WHERE corsa_id=$1 AND stato='confermata' FOR UPDATE NOWAIT",[rideId]);if(acts.rowCount!==1||acts.rows[0].direttrice_id!=null)failOperational('WALLET_EXTENDED_POPBUS_SCOPE_ADMIN_REVIEW');
        const act=acts.rows[0].id;
        await c.query("UPDATE public.popbus_ar_accettazioni SET stato='rilasciata' WHERE attivazione_id=$1 AND stato='confermata'",[act]);
        await c.query("UPDATE public.offerte_autisti SET stato='rifiutata' WHERE attivazione_id=$1 AND stato='accettata'",[act]);
        await c.query("UPDATE public.popbus_attivazione_richieste SET attiva=false WHERE attivazione_id=$1 AND attiva",[act]);
        await c.query("UPDATE public.popbus_attivazioni SET stato='rifiutata' WHERE id=$1 AND stato='confermata'",[act]);
      }
   }
   let captured=0;
   if(partial){
      const leg=completed[0];captured=leg.cents;
      const commission=Number((BigInt(captured)*1500n+5000n)/10000n);
      await captureArWalletTx(c,{userId,groupId:checkoutId,amountCents:captured});
      const paid=await c.query('UPDATE public.wallet_extended_legs SET catturato_cents=$3,commissione_cents=$4,autista_cents=$5 WHERE checkout_id=$1 AND ar_tratta=$2 AND catturato_cents IS NULL RETURNING booking_id',[checkoutId,leg.leg,captured,commission,captured-commission]);
      if(paid.rowCount!==1)failOperational('WALLET_EXTENDED_PARTIAL_CAPTURE_CONFLICT');
   }else await releaseWallet(c,{userId,reservationId:row.riserva_id});
   if(row.ar&&!partial){
      const p=await c.query("UPDATE public.ar_pagamenti SET stato='annullato' WHERE ar_group_id=$1 AND cliente_id=$2 AND metodo='wallet' AND stato='autorizzato' RETURNING id",[checkoutId,userId]);if(p.rowCount!==1)failOperational('WALLET_EXTENDED_AR_CANCEL_INVALID');
      const g=await c.query("UPDATE public.ar_gruppi SET stato='annullato',updated_at=now() WHERE id=$1 AND cliente_id=$2 AND stato='confermato' RETURNING id",[checkoutId,userId]);if(g.rowCount!==1)failOperational('WALLET_EXTENDED_AR_CANCEL_INVALID');
   }
   const change=await c.query("UPDATE public.wallet_checkout_extended SET stato=$2,closed_at=now() WHERE id=$1 AND stato='riservata' RETURNING id",[checkoutId,partial?'catturata':'rilasciata']);if(change.rowCount!==1)failOperational('WALLET_EXTENDED_CANCEL_RACE');
   await c.query('SELECT public.wallet_extended_assert($1)',[checkoutId]);
   return {checkoutId,stato:partial?'parziale_contabilizzato':'credito_rilasciato',replay:false,creditoRiservato:false,confermata:false,pagatoConWallet:partial,saldoDisponibile:(await getWalletBalance(c,userId)).availableCents/100,corseAnnullate:cancelIds.filter(id=>!sharedPlans.some(p=>p.rideId===id)),corseMantenute:sharedPlans.map(p=>p.rideId),compensazionePotenzialeCents:sharedPlans.reduce((n,p)=>n+p.compensation,0),addebitoCents:captured,rilasciatoCents:Number(row.importo_cents)-captured};
 });
}
