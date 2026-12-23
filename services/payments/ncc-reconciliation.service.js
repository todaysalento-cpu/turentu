import { registerStripeAnomaly } from './stripe-anomaly.service.js';

export async function reconcileNccCapture(client,intent) {
  const anomaly=async code=>{
    await registerStripeAnomaly(client,intent,code);
    return {status:'anomaly',code};
  };
  if (!intent || typeof intent.id !== 'string' || !intent.id.startsWith('pi_')) throw new Error('INVALID_PAYMENT_INTENT');
  if (intent.status !== 'succeeded' || intent.currency !== 'eur' || intent.capture_method !== 'manual' || !Number.isSafeInteger(intent.amount_received) || intent.amount_received <= 0) return anomaly('NCC_INVALID_CAPTURE');
  const r=await client.query(
    'SELECT p.id,p.stato,p.importo,p.currency,p.corsa_id AS payment_corsa_id,p.prenotazione_id,pr.corsa_id AS booking_corsa_id,c.stato AS corsa_stato,p.commissione,p.guadagno_autista FROM public.pagamenti p LEFT JOIN public.prenotazioni pr ON pr.id=p.prenotazione_id LEFT JOIN public.corse c ON c.id=COALESCE(p.corsa_id,pr.corsa_id) WHERE p.stripe_payment_intent=$1 FOR UPDATE OF p',
    [intent.id]
  );
  if (r.rowCount !== 1) return anomaly(r.rowCount===0?'NCC_CAPTURE_WITHOUT_PAYMENT':'NCC_DUPLICATE_PAYMENT');
  const p=r.rows[0];
  if (!p.prenotazione_id || !p.booking_corsa_id || !p.corsa_stato) return anomaly('NCC_CAPTURE_WITHOUT_BOOKING');
  if (p.payment_corsa_id!=null && String(p.payment_corsa_id)!==String(p.booking_corsa_id)) return anomaly('NCC_BOOKING_OWNERSHIP_CONFLICT');
  if (p.stato==='rimborsato') return {status:'already_refunded'};
  if (p.corsa_stato!=='completata') return anomaly('NCC_CAPTURE_RIDE_NOT_COMPLETED');
  if (p.stato!=='pagato') return anomaly('NCC_CAPTURE_NOT_RECONCILED');
  const cents=Math.round(Number(p.importo)*100);
  if (p.currency!=='eur' || !Number.isSafeInteger(cents) || cents!==intent.amount_received) return anomaly('NCC_CAPTURE_AMOUNT_MISMATCH');
  const fee=Math.round(Number(p.commissione)*100);
  const gain=Math.round(Number(p.guadagno_autista)*100);
  if (p.commissione==null || p.guadagno_autista==null || !Number.isSafeInteger(fee) || !Number.isSafeInteger(gain) || fee<0 || gain<0 || fee+gain!==cents) return anomaly('NCC_ACCOUNTING_INCOMPLETE');
  return {status:'already_reconciled',paymentId:p.id};
}
