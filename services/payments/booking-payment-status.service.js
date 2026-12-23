
import {
  validateBookingIdempotencyKey
} from './booking-idempotency.service.js';

// BOOKING_PAYMENT_STATUS_V1
// Consultazione esclusivamente in lettura.

export async function inspectBookingPaymentStatus(
  client,
  { userId, key }
) {
  key = validateBookingIdempotencyKey(key);

  const result = await client.query(`
    SELECT
      b.stato AS registry_status,
      b.request_id,
      b.payment_method,
      b.importo_cents,
      b.payment_intent_id,
      b.pending_id,

      p.id AS actual_pending_id,
      p.cliente_id,
      p.stato AS pending_status,
      p.request_id AS pending_request_id,
      p.payment_intent_id AS pending_reference,
      p.prezzo,
      p.expires_at,
      p.expires_at <= clock_timestamp() AS expired,

      d.id AS debit_id,
      d.utente_id AS debit_owner,
      d.importo AS debit_amount,

      r.id AS refund_id,
      r.utente_id AS refund_owner,
      r.importo AS refund_amount,

      (
        d.importo = -(b.importo_cents::numeric / 100)
      ) AS debit_matches,

      (
        p.prezzo = b.importo_cents::numeric / 100
      ) AS price_matches,

      (
        r.importo = -d.importo
      ) AS refund_matches

    FROM public.booking_idempotency b

    LEFT JOIN public.pending p
      ON p.id = b.pending_id

    LEFT JOIN public.transazioni_wallet d
      ON d.riferimento_id = b.request_id::text
      AND d.tipo = 'pagamento_corsa'

    LEFT JOIN public.transazioni_wallet r
      ON r.riferimento_id = b.request_id::text
      AND r.tipo = 'RIMBORSO_CORSA'

    WHERE b.cliente_id = $1
      AND b.idempotency_key = $2::uuid
  `, [userId, key]);

  if(result.rowCount === 0) {

    const cancelled = await client.query(`
      SELECT
        EXISTS(
          SELECT 1
          FROM public.booking_attempt_cancellations
          WHERE cliente_id=$1
            AND idempotency_key=$2::uuid
        ) AS cancelled,
        EXISTS(
          SELECT 1
          FROM public.booking_idempotency
          WHERE cliente_id=$1
            AND idempotency_key=$2::uuid
        ) AS registered
    `,[userId,key]);

    const state = cancelled.rows[0];

    if(state.cancelled && !state.registered){
      return {
        stato:'annullata',
        definitivo:true,
        nuovoPagamentoConsentito:true,
        idempotencyKey:key
      };
    }

    if(state.registered){
      return {
        stato:'da_riconciliare',
        definitivo:false,
        nuovoPagamentoConsentito:false
      };
    }

    return {
      stato: 'non_trovata',
      definitivo: false,
      nuovoPagamentoConsentito: false
    };
  }

  const uncertain = () => ({
    stato: 'da_riconciliare',
    definitivo: false,
    nuovoPagamentoConsentito: false
  });

  if(result.rowCount !== 1) {
    return uncertain();
  }

  const row = result.rows[0];

  if(row.payment_method !== 'wallet') {
    return uncertain();
  }

  if(row.registry_status === 'in_elaborazione') {
    return {
      stato: 'in_elaborazione',
      definitivo: false,
      nuovoPagamentoConsentito: false
    };
  }

  if(row.registry_status !== 'completata') {
    return uncertain();
  }

  const amountCents = Number(row.importo_cents);
  const reference = 'wallet_' + row.request_id;

  if(
    !Number.isSafeInteger(amountCents) ||
    amountCents <= 0 ||
    !row.actual_pending_id ||
    String(row.cliente_id) !== String(userId) ||
    String(row.debit_owner) !== String(userId) ||
    row.pending_request_id !== row.request_id ||
    row.pending_reference !== reference ||
    row.payment_intent_id !== reference ||
    !row.debit_id ||
    row.debit_matches !== true ||
    row.price_matches !== true
  ) {
    return uncertain();
  }

  const base = {
    requestId: row.request_id,
    pendingId: row.pending_id,
    importoCents: amountCents,
    importoAutorizzato: amountCents / 100,
    metodo: 'wallet'
  };

  if(row.refund_id) {

    if(
      String(row.refund_owner) !== String(userId) ||
      row.refund_matches !== true ||
      row.pending_status !== 'rifiutata'
    ) {
      return uncertain();
    }

    return {
      ...base,
      stato: 'rimborsata',
      definitivo: true,
      nuovoPagamentoConsentito: true,
      importoRimborsato: amountCents / 100
    };
  }

  if(
    row.pending_status === 'pending' &&
    row.expired
  ) {
    return {
      ...base,
      stato: 'rimborso_in_attesa',
      definitivo: false,
      nuovoPagamentoConsentito: false
    };
  }

  if(
    !['pending','accettata'].includes(
      row.pending_status
    )
  ) {
    return uncertain();
  }

  return {
    ...base,
    stato: 'completata',
    definitivo: true,
    nuovoPagamentoConsentito: true,
    pagatoConWallet: true,
    pendingStatus: row.pending_status,
    expiresAt: row.expires_at
  };
}
