// DEVELOPMENT DRAFT. Operational caller must validate vehicle, offer, route and driver.
import { getWalletBalance } from './wallet-balance.service.js';
import { captureWallet } from './wallet-capture.service.js';
import { decimalToCents } from './money.service.js';
import { contabilizzaPagamento } from './contabilizzazione.service.js';
import { popbusHoldReference } from './popbus-wallet-hold.service.js';

function fail(code){throw Object.assign(new Error(code),{code,status:409});}
async function lockWalletUser(client,userId){
  if(!Number.isSafeInteger(userId)||userId<=0)fail('INVALID_WALLET_USER');
  const r=await client.query('SELECT id,eliminato_il FROM public.utente WHERE id=$1 FOR UPDATE NOWAIT',[userId]);
  if(r.rowCount!==1||r.rows[0].eliminato_il!=null)fail('WALLET_USER_UNAVAILABLE');
}
export function isPopbusWalletHold(ref){return typeof ref==='string'&&ref.startsWith('popbus_hold:');}
// Immutable request must have current, verified territorial status before offer/acceptance.
export async function inspectPopbusHoldAuthorizationTx(client,{requestId,userId,amountCents}){
  await lockWalletUser(client,userId);
  const x=await client.query(`SELECT r.*,h.reservation_id,h.importo_cents,w.stato AS reservation_state,
    public.popbus_punti_operativi(r) AS territorial_ok, EXISTS(SELECT 1 FROM public.popbus_wallet_cancel_queue cq WHERE cq.richiesta_id=r.id) AS cancellation_requested
    FROM public.richieste_pop_bus r JOIN public.popbus_wallet_hold h ON h.richiesta_id=r.id
    JOIN public.wallet_riserve w ON w.id=h.reservation_id
    WHERE r.id=$1 AND r.cliente_id=$2 FOR UPDATE OF r,h,w NOWAIT`,[requestId,userId]);
  const r=x.rows[0];
  if(x.rowCount!==1||r.payment_intent_id!==popbusHoldReference(String(r.request_id))
      ||r.ar_vincolata===true||r.ar_group_id!=null||r.evento_id!=null||r.territorio_snapshot?.livello!=='L2'
      ||!['in_attesa','in_lavorazione'].includes(r.stato)||r.corsa_id!=null||r.reservation_state!=='riservata'
      ||r.territorial_ok!==true||r.cancellation_requested===true||!r.conferma_entro||Date.parse(r.conferma_entro)<=Date.now())fail('POPBUS_HOLD_AUTHORIZATION_INVALID');
  const held=Number(r.importo_cents),base=decimalToCents(String(r.prezzo));
  if(!Number.isSafeInteger(held)||base<=0||held<base||held!==decimalToCents(String(r.prezzo_massimo_autorizzato))||(amountCents!=null&&(!Number.isSafeInteger(amountCents)||amountCents<base||amountCents>held)))fail('POPBUS_HOLD_AMOUNT_MISMATCH');
  const balance=await getWalletBalance(client,userId);
  if(balance.overdrawn||balance.reservedCents<held)fail('POPBUS_HOLD_COVERAGE_INVALID');
  await client.query('SELECT public.popbus_hold_assert($1)',[r.id]);
  return {request:r,authorizedCents:held,status:'autorizzazione'};
}
// Call inside the actual offer acceptance transaction, after verified offer preflight.
// Existing caller is responsible for inserting the ride/booking and verifying driver authority.
export async function bindPopbusHoldPaymentTx(client,{requestId,userId,bookingId,rideId,amountCents}){
  if(!Number.isSafeInteger(amountCents)||amountCents<=0)fail('POPBUS_HOLD_AMOUNT_MISMATCH');
  const auth=await inspectPopbusHoldAuthorizationTx(client,{requestId,userId,amountCents});
  const match=await client.query(`SELECT pr.id FROM public.prenotazioni pr JOIN public.corse c ON c.id=pr.corsa_id
    WHERE pr.id=$1 AND pr.cliente_id=$2 AND pr.corsa_id=$3 AND pr.prezzo_totale*100=$4
    AND pr.ar_group_id IS NULL AND pr.ar_tratta IS NULL AND c.tipo_corsa='riempimento' AND c.stato<>'completata'
    FOR UPDATE OF pr,c NOWAIT`,[bookingId,userId,rideId,amountCents]);
  if(match.rowCount!==1)fail('POPBUS_HOLD_BOOKING_BINDING_MISMATCH');
  const payment=await client.query(`INSERT INTO public.pagamenti(prenotazione_id,corsa_id,importo,stato,tipo_corsa,currency,popbus_wallet_request_id)
    VALUES($1,$2,$3::numeric/100,'autorizzazione','riempimento','eur',$4) RETURNING *`,[bookingId,rideId,amountCents,requestId]);
  if(payment.rowCount!==1)fail('POPBUS_HOLD_PAYMENT_BINDING_FAILED');
  const changed=await client.query(`UPDATE public.richieste_pop_bus SET stato='convertita',corsa_id=$2 WHERE id=$1
    AND stato IN ('in_attesa','in_lavorazione') AND corsa_id IS NULL AND conferma_entro>clock_timestamp() RETURNING id`,[auth.request.id,rideId]);
  if(changed.rowCount!==1)fail('POPBUS_HOLD_CONVERSION_FAILED');
  await client.query('SELECT public.popbus_hold_assert($1)',[requestId]);
  return payment.rows[0];
}

// End-of-ride capture. Actual corse.service.js must set ride state to completata in
// the same transaction, after validating driver/action and all other preflight.
export async function inspectPopbusHoldAtEndTx(client,{paymentId,rideId}){
  const owner=await client.query(`SELECT h.cliente_id FROM public.pagamenti p JOIN public.popbus_wallet_hold h ON h.richiesta_id=p.popbus_wallet_request_id
    WHERE p.id=$1 AND p.corsa_id=$2`,[paymentId,rideId]);
  if(owner.rowCount!==1)fail('POPBUS_HOLD_PAYMENT_NOT_FOUND');
  const userId=Number(owner.rows[0].cliente_id);
  await lockWalletUser(client,userId);
  const x=await client.query(`SELECT p.*,h.reservation_id,h.importo_cents,r.stato AS request_state,r.corsa_id AS request_ride,
    c.stato AS ride_state,w.stato AS reservation_state,pr.cliente_id,pr.prezzo_totale
    FROM public.pagamenti p JOIN public.popbus_wallet_hold h ON h.richiesta_id=p.popbus_wallet_request_id
    JOIN public.richieste_pop_bus r ON r.id=h.richiesta_id JOIN public.corse c ON c.id=p.corsa_id
    JOIN public.prenotazioni pr ON pr.id=p.prenotazione_id AND pr.corsa_id=c.id
    JOIN public.wallet_riserve w ON w.id=h.reservation_id
    WHERE p.id=$1 AND p.corsa_id=$2 AND h.cliente_id=$3 AND public.popbus_punti_operativi(r)
    FOR UPDATE OF p,r,h,c,pr,w NOWAIT`,[paymentId,rideId,userId]);
  const p=x.rows[0];
  if(x.rowCount!==1||p.ride_state!=='completata'||p.request_state!=='convertita'||String(p.request_ride)!==String(rideId)
    ||Number(p.cliente_id)!==userId||p.stripe_payment_intent!=null||p.tipo_corsa!=='riempimento'||p.currency!=='eur')fail('POPBUS_HOLD_SETTLEMENT_INVALID');
  const held=Number(p.importo_cents),amount=decimalToCents(String(p.importo));
  if(!Number.isSafeInteger(held)||amount<=0||amount>held||decimalToCents(String(p.prezzo_totale))!==amount)fail('POPBUS_HOLD_AMOUNT_MISMATCH');
  if(p.stato==='pagato'){
    await client.query('SELECT public.popbus_hold_assert($1)',[p.popbus_wallet_request_id]);
    return {alreadyCaptured:true,amountCents:amount,userId,payment:p};
  }
  if(p.stato!=='autorizzazione'||p.reservation_state!=='riservata')fail('POPBUS_HOLD_SETTLEMENT_INVALID');
  const balance=await getWalletBalance(client,userId);
  if(balance.overdrawn||balance.reservedCents<held)fail('POPBUS_HOLD_COVERAGE_INVALID');
  return {alreadyCaptured:false,amountCents:amount,userId,payment:p};
}

export async function capturePopbusHoldAtEndTx(client,input){
  const plan=await inspectPopbusHoldAtEndTx(client,input);
  const {alreadyCaptured,amountCents:amount,userId,payment:p}=plan;
  if(alreadyCaptured)return {alreadyCaptured:true,amountCents:amount};
  const paymentId=input.paymentId;
  const cap=await captureWallet(client,{userId,reservationId:p.reservation_id,amountCents:amount});
  if(cap.alreadyCaptured)fail('POPBUS_HOLD_UNEXPECTED_CAPTURE');
  const upd=await client.query("UPDATE public.pagamenti SET stato='pagato',updated_at=now() WHERE id=$1 AND stato='autorizzazione' RETURNING id",[paymentId]);
  if(upd.rowCount!==1)fail('POPBUS_HOLD_CAPTURE_UPDATE_FAILED');
  await contabilizzaPagamento(client,paymentId);
  await client.query('SELECT public.popbus_hold_assert($1)',[p.popbus_wallet_request_id]);
  return {alreadyCaptured:false,amountCents:amount};
}
