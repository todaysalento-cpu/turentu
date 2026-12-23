export async function registerStripeAnomaly(client, intent, code) {
  if (!client || !intent || typeof intent.id !== 'string' || !intent.id.startsWith('pi_')) throw new Error('INVALID_PAYMENT_INTENT');
  if (typeof code !== 'string' || !code.trim()) throw new Error('INVALID_ANOMALY_CODE');
  const amount = Number.isSafeInteger(intent.amount_received) && intent.amount_received >= 0 ? intent.amount_received : null;
  const result = await client.query(
    `INSERT INTO public.stripe_reconciliation_anomalies
      (payment_intent_id, anomaly_code, payment_type, amount_received_cents, currency)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (payment_intent_id, anomaly_code)
     DO UPDATE SET occurrences = stripe_reconciliation_anomalies.occurrences + 1,
       last_seen_at = NOW()
     RETURNING id,status,occurrences`,
    [intent.id,code,intent.metadata?.tipo || null,amount,intent.currency || null]
  );
  return result.rows[0];
}
