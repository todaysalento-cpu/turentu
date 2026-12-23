import {decimalToCents,parseDatabaseCents} from './money.service.js';

import {validateArFinalQuote} from './ar-final-quote.service.js';
import {resolveArQuotePolicy} from './ar-quote-policy.service.js';

export async function inspectArCaptureReadiness(client,{userId,groupId}){
  if(!Number.isSafeInteger(userId)||userId<=0)throw Error('AR_INVALID_USER');
  if(typeof groupId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId))throw Error('AR_INVALID_GROUP');
  const result=await client.query('SELECT g.id,g.cliente_id,g.stato AS group_state,g.andata_tipo,g.ritorno_tipo,g.prezzo_andata_cents,g.prezzo_ritorno_cents,g.payment_intent_andata,g.payment_intent_ritorno,p.id AS payment_id,p.metodo,p.stato AS payment_state,p.importo_autorizzato_cents,p.capture_before FROM public.ar_gruppi g JOIN public.ar_pagamenti p ON p.ar_group_id=g.id AND p.cliente_id=g.cliente_id WHERE g.id=$1 AND g.cliente_id=$2',[groupId,userId]);
  if(result.rowCount!==1)throw Error('AR_UNIFIED_PAYMENT_NOT_FOUND');
  const g=result.rows[0];
  if(g.group_state!=='confermato')throw Error('AR_GROUP_NOT_CONFIRMED');
  if(g.payment_intent_andata!=null||g.payment_intent_ritorno!=null)throw Error('AR_LEGACY_PAYMENT_CONFLICT');
  if(g.payment_state!=='autorizzato')throw Error('AR_PAYMENT_STATE_CONFLICT');
  const r=await client.query('SELECT pr.id,pr.cliente_id,pr.ar_tratta,pr.corsa_id,pr.prezzo_totale,c.stato AS ride_state,c.tipo_corsa AS ride_type,c.veicolo_id,EXISTS(SELECT 1 FROM public.pagamenti p WHERE p.prenotazione_id=pr.id) AS legacy_payment FROM public.prenotazioni pr JOIN public.corse c ON c.id=pr.corsa_id WHERE pr.ar_group_id=$1 ORDER BY pr.id',[groupId]);
  if(r.rowCount!==2)throw Error('AR_INVALID_BOOKING_COUNT');
  const a=r.rows.find(x=>x.ar_tratta==='andata');
  const b=r.rows.find(x=>x.ar_tratta==='ritorno');
  if(!a||!b)throw Error('AR_INVALID_LEGS');
  if(Number(a.cliente_id)!==userId||Number(b.cliente_id)!==userId)throw Error('AR_BOOKING_OWNER_MISMATCH');
  if(a.corsa_id===b.corsa_id)throw Error('AR_DUPLICATE_RIDE');
  if(a.legacy_payment||b.legacy_payment)throw Error('AR_LEGACY_PAYMENT_CONFLICT');
  const andataCents=decimalToCents(a.prezzo_totale);
  const ritornoCents=decimalToCents(b.prezzo_totale);
  const authorizedCents=parseDatabaseCents(g.importo_autorizzato_cents);
  const andataPolicy=resolveArQuotePolicy(g.andata_tipo,a.ride_type);
  const ritornoPolicy=resolveArQuotePolicy(g.ritorno_tipo,b.ride_type);
  const quote=validateArFinalQuote({
    andataAuthorizedCents:parseDatabaseCents(String(g.prezzo_andata_cents)),
    ritornoAuthorizedCents:parseDatabaseCents(String(g.prezzo_ritorno_cents)),
    andataFinalCents:andataCents,
    ritornoFinalCents:ritornoCents,
    andataFixed:andataPolicy.fixed,
    ritornoFixed:ritornoPolicy.fixed
  });
  if(quote.authorizedCents!==authorizedCents)throw Error('AR_AUTHORIZED_QUOTE_MISMATCH');
  const amountCents=quote.finalCents;
  const ready=a.ride_state==='completata'&&b.ride_state==='completata';
  return {ready,groupId:g.id,paymentId:g.payment_id,method:g.metodo,authorizedCents,amountCents,legs:[{bookingId:a.id,rideId:a.corsa_id,vehicleId:a.veicolo_id,state:a.ride_state,leg:a.ar_tratta,amountCents:andataCents},{bookingId:b.id,rideId:b.corsa_id,vehicleId:b.veicolo_id,state:b.ride_state,leg:b.ar_tratta,amountCents:ritornoCents}]};
}
