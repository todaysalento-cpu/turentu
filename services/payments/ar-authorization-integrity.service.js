import {parseDatabaseCents} from './money.service.js';
export function validateArAuthorization({group,payment,booking,nowMs=Date.now()}){
  if(!group||!payment||!booking)throw Error('AR_AUTHORIZATION_DATA_REQUIRED');
  const owner=Number(group.cliente_id);
  if(!Number.isSafeInteger(owner)||owner<=0||String(group.cliente_id)!==String(owner)||String(payment.cliente_id)!==String(owner)||String(booking.cliente_id)!==String(owner))throw Error('AR_AUTHORIZATION_OWNER_MISMATCH');
  if(!group.id||payment.ar_group_id!==group.id||booking.ar_group_id!==group.id)throw Error('AR_AUTHORIZATION_GROUP_MISMATCH');
  if(group.stato!=='confermato')throw Error('AR_GROUP_NOT_CONFIRMED');
  if(payment.stato!=='autorizzato')throw Error('AR_PAYMENT_STATE_CONFLICT');
  if(group.payment_intent_andata!=null||group.payment_intent_ritorno!=null)throw Error('AR_LEGACY_PAYMENT_CONFLICT');
  if(payment.currency!=='eur')throw Error('AR_CURRENCY_INVALID');
  if(!['andata','ritorno'].includes(booking.ar_tratta))throw Error('AR_INVALID_LEG');
  const a=parseDatabaseCents(String(group.prezzo_andata_cents));
  const r=parseDatabaseCents(String(group.prezzo_ritorno_cents));
  const total=a+r;
  if(a<=0||r<=0||!Number.isSafeInteger(total))throw Error('AR_INVALID_ORIGINAL_QUOTE');
  if(parseDatabaseCents(payment.importo_autorizzato_cents)!==total||parseDatabaseCents(payment.importo_autorizzabile_cents)!==total)throw Error('AR_AUTHORIZED_QUOTE_MISMATCH');
  if(parseDatabaseCents(payment.importo_catturato_cents)!==0)throw Error('AR_ALREADY_CAPTURED');
  if(payment.metodo==='wallet'){
    if(!payment.wallet_reservation_id||payment.stripe_payment_intent!=null||payment.capture_before!=null)throw Error('AR_WALLET_REFERENCE_INVALID');
  }else if(payment.metodo==='stripe'){
    if(payment.wallet_reservation_id!=null||typeof payment.stripe_payment_intent!=='string'||!/^pi_[A-Za-z0-9_]+$/.test(payment.stripe_payment_intent))throw Error('AR_STRIPE_REFERENCE_INVALID');
    const deadline=payment.capture_before==null?NaN:new Date(payment.capture_before).getTime();
    if(!Number.isFinite(nowMs)||!Number.isFinite(deadline)||deadline<=nowMs)throw Error('AR_STRIPE_AUTHORIZATION_EXPIRED');
  }else throw Error('AR_PAYMENT_METHOD_INVALID');
  return {model:'unified_ar',state:payment.stato,method:payment.metodo,authorizedCents:booking.ar_tratta==='andata'?a:r,totalAuthorizedCents:total};
}
