import {captureWallet} from './wallet-capture.service.js';
import {parseDatabaseCents} from './money.service.js';
import {lockWalletUser} from './wallet-balance.service.js';
import {reserveWallet} from './wallet-reservation.service.js';
import {runTransactionWithRetry} from './transaction-retry.service.js';
import {getArGroupForUpdate,transitionArGroup} from '../booking/ar-coordinator.service.js';

export async function authorizeArWalletTx(client,{userId,groupId}){
  if(!Number.isSafeInteger(userId)||userId<=0)throw Error('AR_INVALID_USER');
  if(typeof groupId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId))throw Error('AR_INVALID_GROUP');
  groupId=groupId.toLowerCase();
  await lockWalletUser(client,userId);
  const g=await getArGroupForUpdate(client,groupId,userId);
  if(g.payment_intent_andata!=null||g.payment_intent_ritorno!=null)throw Error('AR_LEGACY_PAYMENT_CONFLICT');
  const old=await client.query('SELECT * FROM public.ar_pagamenti WHERE ar_group_id=$1 FOR UPDATE',[groupId]);
  if(old.rowCount===1){
    const p=old.rows[0];
    if(p.metodo!=='wallet')throw Error('AR_PAYMENT_METHOD_CONFLICT');
    if(p.stato!=='autorizzato')throw Error('AR_PAYMENT_STATE_CONFLICT');
    if(!['autorizzato','in_attesa','pronto','confermato'].includes(g.stato))throw Error('AR_GROUP_STATE_INVALID');
    await client.query('SELECT public.ar_assert_wallet_consistency($1)',[p.id]);
    return {payment:p,alreadyAuthorized:true};
  }
  if(g.stato!=='preparazione')throw Error('AR_GROUP_STATE_INVALID');
  const expires=new Date(g.expires_at).getTime();
  if(!Number.isFinite(expires)||expires<=Date.now())throw Error('AR_GROUP_EXPIRED');
  const a=Number(g.prezzo_andata_cents);
  const r=Number(g.prezzo_ritorno_cents);
  const total=a+r;
  if(!Number.isSafeInteger(a)||a<=0||!Number.isSafeInteger(r)||r<=0||!Number.isSafeInteger(total))throw Error('AR_INVALID_PRICE');
  const p=(await client.query('INSERT INTO public.ar_pagamenti(ar_group_id,cliente_id,metodo,importo_autorizzabile_cents) VALUES($1,$2,$3,$4) RETURNING *',[groupId,userId,'wallet',total])).rows[0];
  await transitionArGroup(client,groupId,'preparazione','in_autorizzazione',userId);
  const reservation=(await reserveWallet(client,{userId,service:'viaggi_ar',referenceId:groupId,amountCents:total})).reservation;
  await client.query('UPDATE public.ar_pagamenti SET stato=$1,wallet_reservation_id=$2 WHERE id=$3',['in_autorizzazione',reservation.id,p.id]);
  const result=await client.query('UPDATE public.ar_pagamenti SET stato=$1,importo_autorizzato_cents=$2 WHERE id=$3 RETURNING *',['autorizzato',total,p.id]);
  await transitionArGroup(client,groupId,'in_autorizzazione','autorizzato',userId);
  await client.query('SELECT public.ar_assert_wallet_consistency($1)',[p.id]);
  return {payment:result.rows[0],alreadyAuthorized:false};
}

export async function authorizeArWallet(pool,input){
  return runTransactionWithRetry(pool,client=>authorizeArWalletTx(client,input));
}


// Internal financial primitive. Caller must verify operational completion.
export async function captureArWalletTx(client,{userId,groupId,amountCents}){
  if(!Number.isSafeInteger(userId)||userId<=0)throw Error('AR_INVALID_USER');
  if(typeof groupId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId))throw Error('AR_INVALID_GROUP');
  if(!Number.isSafeInteger(amountCents)||amountCents<=0)throw Error('AR_INVALID_CAPTURE_AMOUNT');
  groupId=groupId.toLowerCase();
  await lockWalletUser(client,userId);
  const g=await getArGroupForUpdate(client,groupId,userId);
  if(g.payment_intent_andata!=null||g.payment_intent_ritorno!=null)throw Error('AR_LEGACY_PAYMENT_CONFLICT');
  if(g.stato!=='confermato')throw Error('AR_GROUP_NOT_CONFIRMED');
  const result=await client.query('SELECT * FROM public.ar_pagamenti WHERE ar_group_id=$1 AND cliente_id=$2 FOR UPDATE',[groupId,userId]);
  if(result.rowCount!==1)throw Error('AR_PAYMENT_NOT_FOUND');
  const p=result.rows[0];
  if(p.metodo!=='wallet')throw Error('AR_PAYMENT_METHOD_CONFLICT');
  if(!p.wallet_reservation_id)throw Error('AR_WALLET_RESERVATION_REQUIRED');
  if(amountCents>parseDatabaseCents(p.importo_autorizzato_cents))throw Error('AR_CAPTURE_EXCEEDS_AUTHORIZATION');
  await client.query('SELECT public.ar_assert_wallet_consistency($1)',[p.id]);
  if(p.stato==='catturato'){
    if(parseDatabaseCents(p.importo_catturato_cents)!==amountCents)throw Error('AR_CAPTURE_CONFLICT');
    return {payment:p,alreadyCaptured:true};
  }
  if(p.stato!=='autorizzato')throw Error('AR_PAYMENT_STATE_CONFLICT');
  const started=await client.query('UPDATE public.ar_pagamenti SET stato=$1 WHERE id=$2 AND stato=$3',['cattura_in_corso',p.id,'autorizzato']);
  if(started.rowCount!==1)throw Error('AR_CAPTURE_TRANSITION_FAILED');
  const capture=await captureWallet(client,{userId,reservationId:p.wallet_reservation_id,amountCents});
  if(capture.alreadyCaptured)throw Error('AR_CAPTURE_INTEGRITY_ERROR');
  const updated=await client.query('UPDATE public.ar_pagamenti SET stato=$1,importo_catturato_cents=$2 WHERE id=$3 AND stato=$4 RETURNING *',['catturato',amountCents,p.id,'cattura_in_corso']);
  if(updated.rowCount!==1)throw Error('AR_CAPTURE_UPDATE_FAILED');
  await client.query('SELECT public.ar_assert_wallet_consistency($1)',[p.id]);
  return {payment:updated.rows[0],alreadyCaptured:false};
}
