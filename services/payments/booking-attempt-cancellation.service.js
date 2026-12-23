
import {
  validateBookingIdempotencyKey
} from './booking-idempotency.service.js';

import {
  inspectBookingPaymentStatus
} from './booking-payment-status.service.js';

// BOOKING_ATTEMPT_CANCELLATION_V1

export async function cancelBookingAttemptTx(
  client,
  {userId,key}
) {

  key = validateBookingIdempotencyKey(key);

  const isolation = await client.query(
    'SHOW transaction_isolation'
  );

  if(
    isolation.rows[0].transaction_isolation
      !== 'read committed'
  ) {
    throw Object.assign(
      new Error('Isolamento non supportato'),
      {
        code:'BOOKING_CANCELLATION_ISOLATION_UNSUPPORTED',
        status:409
      }
    );
  }

  const user = await client.query(`
    SELECT id
    FROM public.utente
    WHERE id=$1
    FOR UPDATE NOWAIT
  `,[userId]);

  if(user.rowCount !== 1) {
    throw Object.assign(
      new Error('Cliente non disponibile'),
      {
        code:'BOOKING_CUSTOMER_NOT_FOUND',
        status:404
      }
    );
  }

  const cancelled = await client.query(`
    SELECT idempotency_key
    FROM public.booking_attempt_cancellations
    WHERE cliente_id=$1
      AND idempotency_key=$2::uuid
  `,[userId,key]);

  const closed = {
    stato:'annullata',
    definitivo:true,
    nuovoPagamentoConsentito:true,
    idempotencyKey:key
  };

  if(cancelled.rowCount === 1) {
    return {
      ...closed,
      alreadyCancelled:true
    };
  }

  const status = await inspectBookingPaymentStatus(
    client,
    {userId,key}
  );

  if(status.stato === 'rimborsata') {
    return {
      ...status,
      idempotencyKey:key,
      nuovoPagamentoConsentito:true
    };
  }

  if(status.stato !== 'non_trovata') {
    return {
      ...status,
      idempotencyKey:key,
      nuovoPagamentoConsentito:false
    };
  }

  const inserted = await client.query(`
    INSERT INTO public.booking_attempt_cancellations
      (cliente_id,idempotency_key)
    VALUES ($1,$2::uuid)
    RETURNING idempotency_key
  `,[userId,key]);

  if(inserted.rowCount !== 1) {
    throw Object.assign(
      new Error('Chiusura non verificata'),
      {
        code:'BOOKING_CANCELLATION_CONFLICT',
        status:409
      }
    );
  }

  return {
    ...closed,
    alreadyCancelled:false
  };
}
