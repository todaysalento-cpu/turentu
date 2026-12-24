// DEVELOPMENT DRAFT, not wired to HTTP or production migrations.
import { randomUUID } from 'node:crypto';
import { bookingRequestHash, validateBookingIdempotencyKey } from './booking-idempotency.service.js';
import { lockWalletUser } from './wallet-balance.service.js';
import { reservePopbusWalletTx,releasePopbusWalletTx,popbusHoldReference } from './popbus-wallet-hold.service.js';

const method='wallet_popbus';
function fail(code){throw Object.assign(new Error(code),{code,status:409});}
export async function claimPopbusWalletAttemptTx(client,{userId,key,body}){
  key=validateBookingIdempotencyKey(key);
  await lockWalletUser(client,userId);
  const digest=bookingRequestHash(body);
  const token=randomUUID();
  const inserted=await client.query(`INSERT INTO public.booking_idempotency(cliente_id,idempotency_key,request_hash,request_id,payment_method)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(cliente_id,idempotency_key) DO NOTHING RETURNING *`,[userId,key,digest,token,method]);
  if(inserted.rowCount===1)return {replay:false,record:inserted.rows[0]};
  const old=await client.query('SELECT * FROM public.booking_idempotency WHERE cliente_id=$1 AND idempotency_key=$2 FOR UPDATE NOWAIT',[userId,key]);
  const r=old.rows[0];
  if(old.rowCount!==1||r.payment_method!==method||r.request_hash!==digest)fail('POPBUS_ATTEMPT_PAYLOAD_CONFLICT');
  if(r.stato!=='completata'||!r.popbus_request_id)fail('POPBUS_ATTEMPT_RECONCILIATION_REQUIRED');
  await client.query('SELECT public.popbus_hold_attempt_assert($1)',[r.popbus_request_id]);
  return {replay:true,record:r};
}

// Requires existing server-side re-quote/commercial/territorial checks performed by caller.
// The request must be inserted in same transaction using claim.record.request_id.
export async function completePopbusWalletAttemptTx(client,{userId,key,requestId,requestToken}){
  key=validateBookingIdempotencyKey(key);
  await lockWalletUser(client,userId);
  const x=await client.query('SELECT * FROM public.booking_idempotency WHERE cliente_id=$1 AND idempotency_key=$2 FOR UPDATE NOWAIT',[userId,key]);
  const b=x.rows[0];
  if(x.rowCount!==1||b.payment_method!==method||b.request_id!==requestToken||b.stato!=='in_elaborazione')fail('POPBUS_ATTEMPT_INVALID_STATE');
  // Verify token belongs to this exact request before creating any reservation.
  const check=await client.query('SELECT id FROM public.richieste_pop_bus WHERE id=$1 AND cliente_id=$2 AND request_id=$3 AND payment_intent_id=$4 FOR UPDATE',[requestId,userId,requestToken,popbusHoldReference(requestToken)]);
  if(check.rowCount!==1)fail('POPBUS_ATTEMPT_REQUEST_MISMATCH');
  const {hold}=await reservePopbusWalletTx(client,{userId,requestId});
  const result=await client.query(`UPDATE public.booking_idempotency SET stato='completata',popbus_request_id=$3,payment_intent_id=$4,importo_cents=$5,completed_at=now(),updated_at=now()
    WHERE cliente_id=$1 AND idempotency_key=$2 AND stato='in_elaborazione' RETURNING *`,[userId,key,requestId,popbusHoldReference(requestToken),hold.importo_cents]);
  if(result.rowCount!==1)fail('POPBUS_ATTEMPT_COMPLETION_FAILED');
  await client.query('SELECT public.popbus_hold_attempt_assert($1)',[requestId]);
  return {record:result.rows[0],hold};
}

export async function inspectPopbusWalletAttempt(client,{userId,key}){
  key=validateBookingIdempotencyKey(key);
  const x=await client.query(`SELECT b.request_id,b.stato,b.importo_cents,b.popbus_request_id,r.stato AS request_state,r.conferma_entro,
    r.conferma_entro<=clock_timestamp() AS elapsed,w.stato AS reservation_state,w.catturato_cents,
    EXISTS(SELECT 1 FROM public.popbus_wallet_cancel_queue cq WHERE cq.richiesta_id=r.id) AS cancellation_requested
    FROM public.booking_idempotency b JOIN public.popbus_wallet_hold h ON h.richiesta_id=b.popbus_request_id
    JOIN public.richieste_pop_bus r ON r.id=h.richiesta_id JOIN public.wallet_riserve w ON w.id=h.reservation_id
    WHERE b.cliente_id=$1 AND b.idempotency_key=$2 AND b.payment_method=$3`,[userId,key,method]);
  if(x.rowCount===0)return null;
  if(x.rowCount!==1)fail('POPBUS_ATTEMPT_RECONCILIATION_REQUIRED');
  const b=x.rows[0];
  await client.query('SELECT public.popbus_hold_attempt_assert($1)',[b.popbus_request_id]);
  const cents=Number(b.importo_cents);
  if(!Number.isSafeInteger(cents)||cents<=0)fail('POPBUS_ATTEMPT_RECONCILIATION_REQUIRED');
  const base={metodo:'wallet_hold',requestId:b.request_id,richiestaId:b.popbus_request_id,importoCents:cents,importoRiservato:cents/100,
    requestState:b.request_state,confermaEntro:b.conferma_entro,idempotencyKey:key};
  if(['in_attesa','in_lavorazione','convertita'].includes(b.request_state)&&b.reservation_state==='riservata'){
    const pending=b.request_state!=='convertita'&&(b.elapsed||b.cancellation_requested);
    return {...base,stato:b.cancellation_requested?'annullamento_in_attesa':pending?'rilascio_in_attesa':'credito_riservato',
      creditoRiservato:true,pagatoConWallet:false,definitivo:!pending,nuovoPagamentoConsentito:false};
  }
  if(b.request_state==='convertita'&&b.reservation_state==='catturata'){
    return {...base,importoAddebitatoCents:Number(b.catturato_cents),stato:'credito_acquisito',creditoRiservato:false,pagatoConWallet:false,definitivo:true,nuovoPagamentoConsentito:false};
  }
  if(['annullata','scaduta','convertita'].includes(b.request_state)&&b.reservation_state==='rilasciata'){
    return {...base,requestState:b.request_state==='convertita'?'annullata':b.request_state,stato:'credito_rilasciato',creditoRiservato:false,pagatoConWallet:false,definitivo:true,nuovoPagamentoConsentito:true};
  }
  fail('POPBUS_ATTEMPT_RECONCILIATION_REQUIRED');
}

// Internal release command; authenticate identity before invoking from public route.
export async function closePopbusWalletAttemptTx(client,{userId,key,reason}){
  if(!['cancel','expiry'].includes(reason))fail('POPBUS_ATTEMPT_INVALID_CLOSE_REASON');
  key=validateBookingIdempotencyKey(key);
  const scope=await client.query('SELECT pg_try_advisory_xact_lock(734021,1) ok');
  if(scope.rows[0]?.ok!==true)fail('POPBUS_HOLD_OFFER_BUSY');
  await lockWalletUser(client,userId);
  const x=await client.query(`SELECT r.* FROM public.booking_idempotency b JOIN public.richieste_pop_bus r ON r.id=b.popbus_request_id
    WHERE b.cliente_id=$1 AND b.idempotency_key=$2 AND b.payment_method=$3 FOR UPDATE OF r NOWAIT`,[userId,key,method]);
  if(x.rowCount!==1)fail('POPBUS_ATTEMPT_NOT_FOUND');
  const r=x.rows[0];
  // No unilateral cancellation of a converted commercial booking: there is no verified
  // cancellation/refund policy in this route. Keep the reservation intact.
  if(r.stato==='convertita'||r.corsa_id!=null){const result=await inspectPopbusWalletAttempt(client,{userId,key});if(result?.stato==='credito_rilasciato')return result;fail('POPBUS_CONFIRMED_CANCELLATION_REQUIRES_COMMERCIAL_FLOW');}
  if(!['in_attesa','in_lavorazione','scaduta','annullata'].includes(r.stato))return inspectPopbusWalletAttempt(client,{userId,key});
  if(['in_attesa','in_lavorazione'].includes(r.stato)){
    const active=await client.query('SELECT EXISTS(SELECT 1 FROM public.popbus_attivazione_richieste WHERE richiesta_id=$1 AND attiva) AS active',[r.id]);
    if(reason==='cancel')await client.query('INSERT INTO public.popbus_wallet_cancel_queue(richiesta_id,cliente_id) VALUES($1,$2) ON CONFLICT(richiesta_id) DO NOTHING',[r.id,userId]);
    if(r.stato==='in_lavorazione'||active.rows[0]?.active===true) return inspectPopbusWalletAttempt(client,{userId,key});
  }
  if(r.stato==='in_attesa'){
    if(reason==='expiry'&&Date.parse(r.conferma_entro)>Date.now())fail('POPBUS_ATTEMPT_NOT_EXPIRED');
    const changed=await client.query(`UPDATE public.richieste_pop_bus SET stato=$2,stato_territoriale=CASE WHEN stato_territoriale IN ('parziale','provvisorio') THEN 'scaduto' ELSE stato_territoriale END
         WHERE id=$1 AND stato='in_attesa' AND corsa_id IS NULL RETURNING id`,[r.id,reason==='expiry'?'scaduta':'annullata']);
    if(changed.rowCount!==1)fail('POPBUS_ATTEMPT_CLOSE_BLOCKED');
  }
  await releasePopbusWalletTx(client,{userId,requestId:r.id});
  return inspectPopbusWalletAttempt(client,{userId,key});
}
