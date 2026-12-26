
import {operationalMode,liveCheckoutEnabled,liveScopeEnabled,assertSessionMode} from './wallet-extended-mode.service.js';
import {walletOperationalEnabled,assertOperationalAccount,materializeWalletRequestsTx,getOperationalLegs,cancelOperationalRequestsTx} from './wallet-extended-operational.service.js';
import {randomUUID} from 'node:crypto';
import {lockCommercialAccountTx} from '../auth/active-account-lock.service.js';
import {bookingRequestHash,validateBookingIdempotencyKey} from './booking-idempotency.service.js';
import {reserveWallet} from './wallet-reservation.service.js';
import {getWalletBalance,lockWalletUser} from './wallet-balance.service.js';
import {releaseWallet} from './wallet-capture.service.js';
import {authorizeArWalletTx} from './ar-wallet-payment.service.js';
import {transitionArGroup} from '../booking/ar-coordinator.service.js';
import {runTransactionWithRetry} from './transaction-retry.service.js';

export function walletExtendedTestEnabled(){
 return process.env.NODE_ENV==='test'&&process.env.WALLET_EXTENDED_TEST_ENABLED==='true'&&process.env.WALLET_BOOKING_ENABLED==='true'&&process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')===true;
}
function fail(code,status=409){throw Object.assign(Error(code),{code,status});}
const types=new Set(['privata','condivisa','popbus']);
export function validateExtendedRequest(body){
 const type=body?.tipo,ar=body?.ar,tratte=body?.tratte;
 if(!types.has(type)||typeof ar!=='boolean'||(!ar&&type!=='condivisa')||!Array.isArray(tratte)||tratte.length!==(ar?2:1)||tratte[0]?.ar_tratta!=='andata'||(ar&&tratte[1]?.ar_tratta!=='ritorno')||body.usaWallet!==true)fail('WALLET_EXTENDED_INPUT_INVALID',400);
 for(const leg of tratte){if(!leg.slot||!Number.isSafeInteger(leg.prezzo_cents)||leg.prezzo_cents<50||!Number.isSafeInteger(leg.slot.posti_richiesti)||leg.slot.posti_richiesti<1||!Number.isFinite(Date.parse(leg.slot.start_datetime)))fail('WALLET_EXTENDED_INPUT_INVALID',400);}
 if(ar&&(tratte[0].slot.posti_richiesti!==tratte[1].slot.posti_richiesti||Date.parse(tratte[1].slot.start_datetime)<=Date.parse(tratte[0].slot.start_datetime)))fail('WALLET_EXTENDED_AR_INVALID',400);
 return {type,ar,tratte};
}
async function status(client,row){
 await client.query('SELECT public.wallet_extended_assert($1)',[row.id]);
 const balance=await getWalletBalance(client,Number(row.cliente_id));
 const operational=row.operativa===true;const links=operational?await getOperationalLegs(client,row):[];const cancellation=operational?(await client.query('SELECT modo,tratte_annullate FROM public.wallet_extended_admin_cancellations WHERE checkout_id=$1',[row.id])).rows[0]:null;const partial=cancellation?.modo==='parziale';const confirmed=!partial&&row.stato!=='rilasciata'&&operational&&links.length===row.tratte.length&&links.every(x=>x.booking_id!=null);
 return {checkoutId:row.id,idempotencyKey:row.idempotency_key,tipo:row.tipo,ar:row.ar,stato:partial?'parziale_contabilizzato':row.stato==='catturata'?'credito_contabilizzato':row.stato==='rilasciata'?'credito_rilasciato':confirmed?'confermata':operational?'in_attesa_autista':'credito_riservato',importoRiservato:Number(row.importo_cents)/100,creditoRiservato:row.stato==='riservata',pagatoConWallet:row.stato==='catturata',addebitoCents:links.reduce((n,x)=>n+Number(x.catturato_cents??0),0),tratteAnnullate:cancellation?.tratte_annullate??[],confermata:confirmed,operativa:operational,prenotazioni:links.map(x=>({tratta:x.ar_tratta,pendingId:x.pending_id,richiestaId:x.popbus_id,bookingId:x.booking_id,corsaId:x.corsa_id,stato:x.corsa_stato})),expiresAt:row.expires_at,saldoDisponibile:balance.availableCents/100,tratte:row.tratte.map(x=>({ar_tratta:x.ar_tratta,prezzo_cents:x.prezzo_cents,massimo_cents:x.massimo_cents}))};
}
async function find(client,userId,key){
 const found=await client.query('SELECT * FROM public.wallet_checkout_extended WHERE cliente_id=$1 AND idempotency_key=$2 FOR UPDATE',[userId,key]);
 return found.rows[0]??null;
}
async function aborted(client,userId,key){const x=await client.query('SELECT 1 FROM public.wallet_extended_abort WHERE cliente_id=$1 AND idempotency_key=$2',[userId,key]);return x.rowCount===1;}
async function noHoldReceipt(client,userId,key){const b=await getWalletBalance(client,userId);return {checkoutId:null,idempotencyKey:key,stato:'annullata_non_creata',creditoRiservato:false,pagatoConWallet:false,confermata:false,operativa:false,importoRiservato:0,saldoDisponibile:b.availableCents/100};}
async function closeTx(client,row){
 if(row.stato==='rilasciata')return status(client,row);if(row.stato==='catturata')fail('WALLET_EXTENDED_ALREADY_CAPTURED');
 if(row.operativa){assertSessionMode(row);await cancelOperationalRequestsTx(client,row);}
 const userId=Number(row.cliente_id);
 if(row.ar){const group=await client.query('SELECT stato FROM public.ar_gruppi WHERE id=$1 FOR UPDATE',[row.id]);await transitionArGroup(client,row.id,group.rows[0].stato,'annullamento_richiesto',userId);}
 await releaseWallet(client,{userId,reservationId:row.riserva_id});
 if(row.ar){
  const u=await client.query("UPDATE public.ar_pagamenti SET stato='annullato' WHERE ar_group_id=$1 AND cliente_id=$2 AND metodo='wallet' AND stato='autorizzato'",[row.id,userId]);
  if(u.rowCount!==1)fail('WALLET_EXTENDED_AR_CANCEL_INVALID');
  await transitionArGroup(client,row.id,'annullamento_richiesto','annullato',userId);
 }
 const updated=await client.query("UPDATE public.wallet_checkout_extended SET stato='rilasciata',closed_at=now() WHERE id=$1 AND stato='riservata' RETURNING *",[row.id]);
 if(updated.rowCount!==1)fail('WALLET_EXTENDED_RELEASE_INVALID');
 return status(client,updated.rows[0]);
}
export async function extendedWalletStatus(pool,{userId,key,cancel=false}){
 key=validateBookingIdempotencyKey(key);
 return runTransactionWithRetry(pool,async client=>{
   const lock=await client.query('SELECT pg_try_advisory_xact_lock(734021,1) AS ok');if(lock.rows[0]?.ok!==true)fail('WALLET_EXTENDED_FORMATION_BUSY');
   await lockWalletUser(client,userId);
   const row=await find(client,userId,key);if(!row){if(cancel&&!walletExtendedTestEnabled()&&operationalMode()!=='LIVE')fail('WALLET_EXTENDED_TEST_DISABLED',503);if(cancel)await client.query('INSERT INTO public.wallet_extended_abort(cliente_id,idempotency_key) VALUES($1,$2) ON CONFLICT DO NOTHING',[userId,key]);if(await aborted(client,userId,key))return noHoldReceipt(client,userId,key);fail('WALLET_EXTENDED_NOT_FOUND',404);}
   const receipt=await status(client,row);return cancel||(row.stato==='riservata'&&!receipt.confermata&&Date.parse(row.expires_at)<=Date.now())?closeTx(client,row):receipt;
 });
}
export async function prepareExtendedWallet(pool,{userId,key,body,quoteLegs,validateInTx}){
 const live=operationalMode()==='LIVE';if(!walletExtendedTestEnabled()&&!live)fail('WALLET_EXTENDED_TEST_DISABLED',503);
 key=validateBookingIdempotencyKey(key);
 const {type,ar,tratte}=validateExtendedRequest(body),hash=bookingRequestHash(body);
 // Recovery happens before requoting an intent already recorded.
 const prior=await runTransactionWithRetry(pool,async c=>{await lockWalletUser(c,userId);if(await aborted(c,userId,key))return noHoldReceipt(c,userId,key);const row=await find(c,userId,key);if(!row)return null;if(row.request_hash!==hash)fail('WALLET_EXTENDED_IDEMPOTENCY_CONFLICT');if(row.operativa)assertSessionMode(row);return row.stato==='riservata'&&!row.operativa&&Date.parse(row.expires_at)<=Date.now()?closeTx(c,row):status(c,row);});
 if(prior)return {...prior,replay:true};
 if(live&&!liveScopeEnabled(type,ar))fail('WALLET_EXTENDED_LIVE_SCOPE_DISABLED',503);
 const quotes=await quoteLegs({type,ar,tratte});
 return runTransactionWithRetry(pool,async c=>{
   const operational=walletOperationalEnabled();if(operational)await assertOperationalAccount(c,userId);else await lockCommercialAccountTx(c,userId);
   if(await aborted(c,userId,key))return {...await noHoldReceipt(c,userId,key),replay:true};
   const again=await find(c,userId,key);
   if(again){if(again.operativa)assertSessionMode(again);if(again.request_hash!==hash)fail('WALLET_EXTENDED_IDEMPOTENCY_CONFLICT');return {...(again.stato==='riservata'&&!again.operativa&&Date.parse(again.expires_at)<=Date.now()?await closeTx(c,again):await status(c,again)),replay:true};}
   // Do not allow this test checkout to create another hold when a prior one is unresolved.
   const active=await c.query("SELECT * FROM public.wallet_checkout_extended WHERE cliente_id=$1 AND stato='riservata' ORDER BY id FOR UPDATE",[userId]);
   for(const old of active.rows){if(Date.parse(old.expires_at)>Date.now()||old.operativa)fail('WALLET_EXTENDED_PREVIOUS_ACTIVE');await closeTx(c,old);}
   const validated=await validateInTx(c,{type,ar,quotes});
   if(!Array.isArray(validated)||validated.length!==tratte.length||validated.some((x,i)=>x.ar_tratta!==tratte[i].ar_tratta||!Number.isSafeInteger(x.prezzo_cents)||!Number.isSafeInteger(x.massimo_cents)||x.prezzo_cents<50||x.massimo_cents<x.prezzo_cents||x.prezzo_cents!==tratte[i].prezzo_cents||Date.parse(x.when)<=Date.now()))fail('WALLET_EXTENDED_INVALID_QUOTE');
   const amount=validated.reduce((n,x)=>n+x.massimo_cents,0);if(!Number.isSafeInteger(amount)||amount<50)fail('WALLET_EXTENDED_INVALID_QUOTE');
   const id=randomUUID(),expiresAt=new Date(Math.min(operational&&type==='popbus'?Infinity:Date.now()+30*60000,...validated.map(x=>Math.min(Date.parse(x.when),x.deadline?Date.parse(x.deadline):Infinity))));
   if(!Number.isFinite(expiresAt.getTime())||expiresAt<=new Date())fail('WALLET_EXTENDED_EXPIRED');
   let reservation;
   if(ar){
     await c.query("INSERT INTO public.ar_gruppi(id,cliente_id,stato,andata_tipo,ritorno_tipo,prezzo_andata_cents,prezzo_ritorno_cents,expires_at) VALUES($1,$2,'preparazione',$3,$3,$4,$5,$6)",[id,userId,type,validated[0].massimo_cents,validated[1].massimo_cents,expiresAt.toISOString()]);
     const result=await authorizeArWalletTx(c,{userId,groupId:id});reservation=result.payment.wallet_reservation_id;
   }else{
     const result=await reserveWallet(c,{userId,service:'shared_single',referenceId:id,amountCents:amount});reservation=result.reservation.id;
   }
   const inserted=await c.query(live?"INSERT INTO public.wallet_checkout_extended(id,cliente_id,idempotency_key,request_hash,tipo,ar,ar_group_id,riserva_id,importo_cents,tratte,expires_at,operativa,ambiente_checkout) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,true,'LIVE') RETURNING *":operational?"INSERT INTO public.wallet_checkout_extended(id,cliente_id,idempotency_key,request_hash,tipo,ar,ar_group_id,riserva_id,importo_cents,tratte,expires_at,operativa) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,true) RETURNING *":"INSERT INTO public.wallet_checkout_extended(id,cliente_id,idempotency_key,request_hash,tipo,ar,ar_group_id,riserva_id,importo_cents,tratte,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11) RETURNING *",[id,userId,key,hash,type,ar,ar?id:null,reservation,amount,JSON.stringify(validated),expiresAt.toISOString()]);
   if(inserted.rowCount!==1)fail('WALLET_EXTENDED_SESSION_FAILED');
   if(operational)await materializeWalletRequestsTx(c,inserted.rows[0]);
   return {...await status(c,inserted.rows[0]),replay:false};
 });
}
export async function expireExtendedWallet(pool){
 const rows=await pool.query(walletOperationalEnabled()?"SELECT w.cliente_id,w.idempotency_key FROM public.wallet_checkout_extended w WHERE COALESCE(to_jsonb(w)->>'ambiente_checkout','TEST')=$1 AND w.stato='riservata' AND w.expires_at<=now() AND NOT EXISTS(SELECT 1 FROM public.wallet_extended_legs l WHERE l.checkout_id=w.id AND l.booking_id IS NOT NULL) ORDER BY w.expires_at LIMIT 100":"SELECT cliente_id,idempotency_key FROM public.wallet_checkout_extended WHERE stato='riservata' AND expires_at<=now() ORDER BY expires_at LIMIT 100",walletOperationalEnabled()?[operationalMode()]:[]);
 let released=0;for(const row of rows.rows){try{const result=await extendedWalletStatus(pool,{userId:Number(row.cliente_id),key:row.idempotency_key});if(result.stato==='credito_rilasciato')released++;}catch(e){if(!['WALLET_EXTENDED_FORMATION_BUSY','WALLET_EXTENDED_POPBUS_CANCEL_RECONCILIATION'].includes(e.code)&&!['55P03','40P01','40001'].includes(e.code))console.error('[WALLET EXTENDED EXPIRY]',e.code??e.message);}}return released;
}
