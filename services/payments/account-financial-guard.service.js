
import { getWalletBalance } from './wallet-balance.service.js';

// ACCOUNT_FINANCIAL_GUARD_V2
// ACCOUNT_FINANCIAL_GUARD_V3
export async function inspectAccountFinancialStatus(client, userId) {
  if (!Number.isSafeInteger(userId) || userId <= 0 || userId > 2147483647) {
    throw new Error('INVALID_ACCOUNT_USER');
  }

  const isolation = await client.query(
    'SHOW transaction_isolation'
  );

  if (isolation.rows[0].transaction_isolation !== 'read committed') {
    throw new Error('ACCOUNT_FINANCIAL_ISOLATION_UNSUPPORTED');
  }

  const user = await client.query(
    `SELECT id, eliminato_il
     FROM public.utente
     WHERE id = $1
     FOR UPDATE NOWAIT`,
    [userId]
  );

  if (user.rowCount !== 1) {
    throw new Error('ACCOUNT_NOT_FOUND');
  }

  if (user.rows[0].eliminato_il !== null) {
    throw new Error('ACCOUNT_ALREADY_DELETED');
  }

  const wallet = await getWalletBalance(client, userId);

  const result = await client.query(`
    WITH payment_refs AS (
      SELECT p.stripe_payment_intent AS ref
      FROM public.pagamenti p
      JOIN public.prenotazioni pr
        ON pr.id = p.prenotazione_id
      WHERE pr.cliente_id = $1

      UNION

      SELECT stripe_payment_intent
      FROM public.ar_pagamenti
      WHERE cliente_id = $1

      UNION

      SELECT payment_intent_id
      FROM public.pending
      WHERE cliente_id = $1

      UNION

      SELECT payment_intent_id
      FROM public.richieste_pop_bus
      WHERE cliente_id = $1

      UNION

      SELECT payment_intent_id
      FROM public.popbus_riserve
      WHERE cliente_id = $1

      UNION

      SELECT payment_intent_andata
      FROM public.ar_gruppi
      WHERE cliente_id = $1

      UNION

      SELECT payment_intent_ritorno
      FROM public.ar_gruppi
      WHERE cliente_id = $1

      UNION

      SELECT riferimento_id
      FROM public.transazioni_wallet
      WHERE utente_id = $1
        AND tipo = 'RICARICA_WALLET'
    )
    SELECT
      (
        SELECT count(*)
        FROM public.pagamenti p
        JOIN public.prenotazioni pr
          ON pr.id = p.prenotazione_id
        WHERE pr.cliente_id = $1
          AND p.stato NOT IN (
            'pagato',
            'rimborsato',
            'annullato'
          )
      ) AS legacy_open,

      (
        SELECT count(*)
        FROM public.ar_pagamenti
        WHERE cliente_id = $1
          AND stato NOT IN (
            'catturato',
            'annullato',
            'scaduto'
          )
      ) AS ar_open,

      (
        SELECT count(*)
        FROM public.wallet_riserve
        WHERE utente_id = $1
          AND stato = 'riservata'
      ) AS reservations_open,

      (
        SELECT count(*)
        FROM public.stripe_reconciliation_anomalies s
        WHERE s.status <> 'resolved'
          AND s.payment_intent_id IN (
            SELECT ref
            FROM payment_refs
            WHERE ref IS NOT NULL
          )
      ) AS anomalies_open,

      (
        SELECT count(*)
        FROM public.pending p
        WHERE p.cliente_id = $1
          AND p.stato = 'pending'
          AND (
            p.payment_intent_id IS NOT NULL
            OR EXISTS (
              SELECT 1
              FROM public.transazioni_wallet w
              WHERE w.utente_id = $1
                AND w.tipo = 'pagamento_corsa'
                AND w.riferimento_id =
                    p.request_id::text
            )
          )
      ) AS pending_financial_open,

      (
        SELECT count(*)
        FROM public.booking_idempotency b
        WHERE b.cliente_id = $1
          AND b.stato <> 'completata'
      ) AS booking_attempts_open,

      (
        SELECT count(*)
        FROM public.wallet_ricariche r
        WHERE r.utente_id = $1
          AND r.stato IN (
            'in_creazione',
            'in_attesa',
            'da_riconciliare'
          )
      ) AS wallet_recharges_open
  `, [userId]);

  const row = result.rows[0];

  const counts = {
    legacyOpen: Number(row.legacy_open),
    arOpen: Number(row.ar_open),
    reservationsOpen: Number(row.reservations_open),
    anomaliesOpen: Number(row.anomalies_open),
    pendingFinancialOpen:
      Number(row.pending_financial_open),
    bookingAttemptsOpen:
      Number(row.booking_attempts_open),
    walletRechargesOpen:
      Number(row.wallet_recharges_open)
  };

  if (Object.values(counts).some(
    n => !Number.isSafeInteger(n) || n < 0
  )) {
    throw new Error('INVALID_ACCOUNT_FINANCIAL_COUNTS');
  }

  const blockers = [];

  if (wallet.balanceCents !== 0) {
    blockers.push('WALLET_BALANCE_NOT_ZERO');
  }

  if (
    wallet.reservedCents !== 0 ||
    counts.reservationsOpen > 0
  ) {
    blockers.push('WALLET_RESERVATIONS_OPEN');
  }

  if (wallet.overdrawn) {
    blockers.push('WALLET_INTEGRITY_ERROR');
  }

  if (counts.legacyOpen > 0) {
    blockers.push('LEGACY_PAYMENTS_OPEN');
  }

  if (counts.arOpen > 0) {
    blockers.push('AR_PAYMENTS_OPEN');
  }

  if (counts.anomaliesOpen > 0) {
    blockers.push('STRIPE_RECONCILIATION_OPEN');
  }

  if (counts.pendingFinancialOpen > 0) {
    blockers.push('PENDING_FINANCIAL_OPEN');
  }

  if (counts.bookingAttemptsOpen > 0) {
    blockers.push('BOOKING_ATTEMPTS_OPEN');
  }

  if(counts.walletRechargesOpen > 0){
    blockers.push('WALLET_RECHARGES_OPEN');
  }

  return {
    userId,
    financialChecksPassed: blockers.length === 0,
    wallet,
    ...counts,
    blockers
  };
}
