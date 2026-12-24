// DEVELOPMENT DRAFT ONLY: the rollout gate is intentionally sealed off.
import { lockWalletUser } from './wallet-balance.service.js';
import { reserveWallet } from './wallet-reservation.service.js';
import { releaseWallet } from './wallet-capture.service.js';
import { decimalToCents } from './money.service.js';

export const POPBUS_HOLD_SERVICE='popbus_single';
const marker='popbus_hold:';
const token=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function fail(code){throw Object.assign(new Error(code),{code,status:409});}
export function popbusHoldReference(requestToken){
  if(typeof requestToken!=='string'||!token.test(requestToken))fail('POPBUS_HOLD_INVALID_TOKEN');
  return marker+requestToken;
}
async function loadRequest(client,{requestId,userId}){
  if(!Number.isSafeInteger(userId)||userId<=0||!/^\d+$/.test(String(requestId)))fail('POPBUS_HOLD_INVALID_IDENTITY');
  await lockWalletUser(client,userId);
  const x=await client.query('SELECT * FROM public.richieste_pop_bus WHERE id=$1 AND cliente_id=$2 FOR UPDATE',[requestId,userId]);
  if(x.rowCount!==1)fail('POPBUS_HOLD_REQUEST_NOT_FOUND');
  const r=x.rows[0];
  if(r.payment_intent_id!==popbusHoldReference(String(r.request_id))||r.ar_vincolata===true||r.ar_group_id!=null)fail('POPBUS_HOLD_INVALID_REQUEST');
  return r;
}
async function findHold(client,r){
  const x=await client.query('SELECT * FROM public.popbus_wallet_hold WHERE richiesta_id=$1 FOR UPDATE',[r.id]);
  return x.rows[0];
}
// Caller creates the marker request and reserves in the *same* DB transaction.
// Amount is server-derived from the request; no user-supplied amount accepted.
// Settlement transitions must satisfy the 135/136 deferred financial guards.
export async function reservePopbusWalletTx(client,input){
  const r=await loadRequest(client,input);
  if(r.stato!=='in_attesa'||r.corsa_id!=null||!['validato','parziale','provvisorio'].includes(r.stato_territoriale))fail('POPBUS_HOLD_INVALID_STATE');
  if(!r.conferma_entro||!Number.isFinite(Date.parse(r.conferma_entro))||Date.parse(r.conferma_entro)<=Date.now())fail('POPBUS_HOLD_DEADLINE_EXPIRED');
  const base=decimalToCents(String(r.prezzo)),amount=decimalToCents(String(r.prezzo_massimo_autorizzato));
  if(base<=0||amount<base)fail('POPBUS_HOLD_PRICE_MISMATCH');
  const old=await findHold(client,r);
  if(old){await client.query('SELECT public.popbus_hold_assert($1)',[r.id]);return {hold:old,alreadyReserved:true};}
  let reservation;
  try { ({reservation}=await reserveWallet(client,{userId:input.userId,service:POPBUS_HOLD_SERVICE,referenceId:String(r.request_id),amountCents:amount})); }
  catch(e) { if(e.message==='WALLET_INSUFFICIENT_FUNDS')fail('WALLET_INSUFFICIENT_FUNDS'); throw e; }
  const inserted=await client.query('INSERT INTO public.popbus_wallet_hold(richiesta_id,cliente_id,request_token,reservation_id,importo_cents) VALUES($1,$2,$3,$4,$5) RETURNING *',[r.id,input.userId,r.request_id,reservation.id,amount]);
  if(inserted.rowCount!==1)fail('POPBUS_HOLD_INSERT_FAILED');
  await client.query('SELECT public.popbus_hold_assert($1)',[r.id]);
  return {hold:inserted.rows[0],alreadyReserved:false};
}
// Cancellation authorization is enforced by the authenticated route/expiry worker.
// This primitive releases only after an authoritative terminal request state.
export async function releasePopbusWalletTx(client,input){
  const r=await loadRequest(client,input);
  if(!['annullata','scaduta'].includes(r.stato)||r.corsa_id!=null)fail('POPBUS_HOLD_RELEASE_BLOCKED');
  const h=await findHold(client,r);
  if(!h)fail('POPBUS_HOLD_NOT_FOUND');
  const result=await releaseWallet(client,{userId:input.userId,reservationId:h.reservation_id});
  await client.query('SELECT public.popbus_hold_assert($1)',[r.id]);
  return {hold:h,alreadyReleased:result.alreadyReleased};
}
