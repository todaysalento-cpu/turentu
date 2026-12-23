
import {assertLaunchEnabled} from '../production-guard/commercial-launch.service.js';
import { createHash, randomUUID } from 'node:crypto';

function fail(code,status=409) {
  throw Object.assign(new Error(code),{code,status});
}

function canonical(value) {
  if(Array.isArray(value)) {
    return value.map(canonical);
  }

  if(value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map(
        key=>[key,canonical(value[key])]
      )
    );
  }

  return value;
}

export function bookingRequestHash(body) {
  return createHash('sha256')
    .update(JSON.stringify(canonical(body)))
    .digest('hex');
}

export function validateBookingIdempotencyKey(key) {
  if(
    typeof key !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)
  ) {
    fail('BOOKING_IDEMPOTENCY_KEY_INVALID',400);
  }

  return key.toLowerCase();
}

export async function claimBookingIdempotencyTx(
  client,
  {userId,key,body,method}
) {
  key = validateBookingIdempotencyKey(key);

  if(method !== 'wallet') {
    fail('BOOKING_IDEMPOTENCY_METHOD_UNSUPPORTED');
  }

  const isolation = await client.query(
    'SHOW transaction_isolation'
  );

  if(
    isolation.rows[0].transaction_isolation !==
    'read committed'
  ) {
    fail('BOOKING_IDEMPOTENCY_ISOLATION_UNSUPPORTED');
  }

  const hash = bookingRequestHash(body);
  const requestId = randomUUID();

  const inserted = await client.query(
    `INSERT INTO public.booking_idempotency
      (
        cliente_id,
        idempotency_key,
        request_hash,
        request_id,
        payment_method
      )
      VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (cliente_id,idempotency_key)
      DO NOTHING
      RETURNING *`,
    [userId,key,hash,requestId,method]
  );

  if(inserted.rowCount === 1) {
    assertLaunchEnabled('WALLET_BOOKING_ENABLED');
    return {
      replay:false,
      record:inserted.rows[0]
    };
  }

  const existing = await client.query(
    `SELECT *
     FROM public.booking_idempotency
     WHERE cliente_id=$1
       AND idempotency_key=$2
     FOR UPDATE NOWAIT`,
    [userId,key]
  );

  if(existing.rowCount !== 1) {
    fail('BOOKING_IDEMPOTENCY_RECORD_CONFLICT');
  }

  const record = existing.rows[0];

  if(
    record.request_hash !== hash ||
    record.payment_method !== method
  ) {
    fail('BOOKING_IDEMPOTENCY_PAYLOAD_CONFLICT');
  }

  if(record.stato === 'da_riconciliare') {
    fail('BOOKING_IDEMPOTENCY_RECONCILIATION_REQUIRED');
  }

  if(record.stato !== 'completata') {
    fail('BOOKING_IDEMPOTENCY_IN_PROGRESS');
  }

  return {replay:true,record};
}

export async function completeWalletBookingTx(
  client,
  {userId,key,requestId,pendingId,amountCents}
) {
  key = validateBookingIdempotencyKey(key);

  if(
    !Number.isSafeInteger(amountCents) ||
    amountCents <= 0
  ) {
    fail('BOOKING_IDEMPOTENCY_AMOUNT_INVALID');
  }

  const paymentReference = 'wallet_'+requestId;

  const verified = await client.query(
    `SELECT p.id
     FROM public.pending p
     JOIN public.transazioni_wallet w
       ON w.riferimento_id=p.request_id::text
      AND w.tipo='pagamento_corsa'
      AND w.utente_id=p.cliente_id
     WHERE p.id=$1
       AND p.cliente_id=$2
       AND p.request_id=$3::uuid
       AND p.payment_intent_id=$4
       AND p.tipo_corsa='privata'
       AND p.stato='pending'
       AND p.ar_group_id IS NULL
       AND p.ar_tratta IS NULL
       AND p.ar_vincolata=false
       AND p.prezzo=$5::numeric/100
       AND w.importo=-p.prezzo
       AND NOT EXISTS (
         SELECT 1
         FROM public.transazioni_wallet r
         WHERE r.riferimento_id=w.riferimento_id
           AND r.tipo='RIMBORSO_CORSA'
       )
     FOR UPDATE OF p NOWAIT`,
    [
      pendingId,
      userId,
      requestId,
      paymentReference,
      amountCents
    ]
  );

  if(verified.rowCount !== 1) {
    fail('BOOKING_IDEMPOTENCY_FINANCIAL_CONFLICT');
  }

  const completed = await client.query(
    `UPDATE public.booking_idempotency
     SET stato='completata',
         pending_id=$4,
         payment_intent_id=$5,
         importo_cents=$6,
         completed_at=NOW(),
         updated_at=NOW()
     WHERE cliente_id=$1
       AND idempotency_key=$2
       AND request_id=$3::uuid
       AND payment_method='wallet'
       AND stato='in_elaborazione'
     RETURNING *`,
    [
      userId,
      key,
      requestId,
      pendingId,
      paymentReference,
      amountCents
    ]
  );

  if(completed.rowCount !== 1) {
    fail('BOOKING_IDEMPOTENCY_COMPLETION_CONFLICT');
  }

  return completed.rows[0];
}
