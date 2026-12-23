
import { getWalletBalance } from './wallet-balance.service.js';

// PRODUCTION_WALLET_REFUND_V2

function fail(code) {
  throw Object.assign(new Error(code), {
    code,
    status: 409
  });
}

export async function refundPrivatePendingWalletTx(
  client,
  pendingId,
  reason
) {
  if (!['expired', 'rejected'].includes(reason)) {
    fail('WALLET_REFUND_INVALID_REASON');
  }

  const isolation = await client.query(
    'SHOW transaction_isolation'
  );

  if (
    isolation.rows[0].transaction_isolation
    !== 'read committed'
  ) {
    fail('WALLET_REFUND_ISOLATION_UNSUPPORTED');
  }

  // Serializzazione con l'accettazione della richiesta.
  const { rows: [pending] } = await client.query(`
    SELECT id, cliente_id, tipo_corsa, stato,
           prezzo, request_id, payment_intent_id,
           ar_vincolata, ar_group_id,
           expires_at <= NOW() AS expired
    FROM public.pending
    WHERE id = $1
    FOR UPDATE NOWAIT
  `, [pendingId]);

  if (!pending) {
    fail('WALLET_REFUND_PENDING_NOT_FOUND');
  }

  if (
    pending.tipo_corsa !== 'privata' ||
    pending.ar_vincolata ||
    pending.ar_group_id !== null
  ) {
    fail('WALLET_REFUND_UNSUPPORTED_BOOKING');
  }

  const ref = String(pending.request_id ?? '');

  if (
    !ref ||
    pending.payment_intent_id !== `wallet_${ref}`
  ) {
    fail('WALLET_REFUND_REFERENCE_CONFLICT');
  }

  // Serializzazione delle operazioni sul saldo.
  const owner = await client.query(`
    SELECT id
    FROM public.utente
    WHERE id = $1
    FOR UPDATE NOWAIT
  `, [pending.cliente_id]);

  if (owner.rowCount !== 1) {
    fail('WALLET_REFUND_OWNER_NOT_FOUND');
  }

  // Verifica addebito originale.
  const { rows: [debit] } = await client.query(`
    SELECT id, utente_id, importo,
           importo = -$2::numeric AS amount_matches
    FROM public.transazioni_wallet
    WHERE tipo = 'pagamento_corsa'
      AND riferimento_id = $1
  `, [ref, pending.prezzo]);

  if (!debit) {
    fail('WALLET_REFUND_DEBIT_NOT_FOUND');
  }

  if (
    String(debit.utente_id) !==
    String(pending.cliente_id)
  ) {
    fail('WALLET_REFUND_OWNER_CONFLICT');
  }

  if (!debit.amount_matches) {
    fail('WALLET_REFUND_AMOUNT_CONFLICT');
  }

  // Nessun rimborso se esiste un pagamento operativo.
  const payment = await client.query(`
    SELECT id
    FROM public.pagamenti
    WHERE stripe_payment_intent = $1
    LIMIT 1
  `, [pending.payment_intent_id]);

  if (payment.rowCount > 0) {
    fail('WALLET_REFUND_PAYMENT_ALREADY_EXISTS');
  }

  // Controllo idempotenza.
  const existing = await client.query(`
    SELECT id
    FROM public.transazioni_wallet
    WHERE tipo = 'RIMBORSO_CORSA'
      AND riferimento_id = $1
  `, [ref]);

  if (existing.rowCount > 0) {
    if (pending.stato !== 'rifiutata') {
      fail('WALLET_REFUND_STATE_CONFLICT');
    }

    return {
      success: true,
      alreadyRefunded: true,
      refundId: existing.rows[0].id,
      balance: await getWalletBalance(
        client, pending.cliente_id
      )
    };
  }

  if (pending.stato !== 'pending') {
    fail('WALLET_REFUND_STATE_CONFLICT');
  }

  if (reason === 'expired' && !pending.expired) {
    fail('WALLET_REFUND_NOT_EXPIRED');
  }

  // Accredito esatto dell'addebito originale.
  const refund = await client.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id, tipo, importo, riferimento_id)
    SELECT utente_id,
           'RIMBORSO_CORSA',
           -importo,
           riferimento_id
    FROM public.transazioni_wallet
    WHERE id = $1
      AND tipo = 'pagamento_corsa'
    RETURNING id, importo
  `, [debit.id]);

  if (refund.rowCount !== 1) {
    fail('WALLET_REFUND_INSERT_FAILED');
  }

  // Conservazione dello storico operativo.
  const updated = await client.query(`
    UPDATE public.pending
    SET stato = 'rifiutata'
    WHERE id = $1
      AND stato = 'pending'
    RETURNING id
  `, [pending.id]);

  if (updated.rowCount !== 1) {
    fail('WALLET_REFUND_TRANSITION_FAILED');
  }

  return {
    success: true,
    alreadyRefunded: false,
    refundId: refund.rows[0].id,
    amount: refund.rows[0].importo,
    balance: await getWalletBalance(
      client, pending.cliente_id
    )
  };
}
