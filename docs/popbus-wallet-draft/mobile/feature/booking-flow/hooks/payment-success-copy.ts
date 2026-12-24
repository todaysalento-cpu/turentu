export type PaymentReceipt = {
  method: 'card' | 'wallet' | 'wallet_hold' | 'wallet_hold_captured';
  amount: number;
  confirmationDeadline?: string | null;
  pendingStatus?: string;
  walletVerification?: {
    userId: string;
    key: string;
  };
};
type Ride = { punti_da_confermare?: boolean; id?: unknown; tipo?: unknown; tipo_corsa?: unknown };

export function isPopbusPayment(ride: Ride) {
  return [ride.tipo, ride.tipo_corsa].some(value => String(value ?? '').toLowerCase().replace(/[-_\s]/g, '') === 'popbus') || String(ride.id ?? '').startsWith('virtual_pop_');
}

export function paymentSuccessCopy(ride: Ride, receipt: PaymentReceipt) {
  const amount = receipt.amount.toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
  if(receipt.method==='wallet_hold_captured')return {title:'Corsa PopBus contabilizzata',message:'Importo Wallet acquisito: '+amount+'.'};
  if(receipt.method==='wallet_hold'&&receipt.pendingStatus==='convertita')return {
    title:'Corsa PopBus confermata',message:'Credito riservato: '+amount+'. Addebito solo a fine corsa.'};
  const payment = receipt.method==='wallet_hold'
    ? 'Credito riservato: '+amount+'. Nessun addebito definitivo ora. Se la corsa non si forma entro il termine, il credito viene liberato.'
    : receipt.method === 'wallet'
    ? `L’importo di ${amount} è stato utilizzato dal tuo portafoglio.`
    : `L’importo di ${amount} è stato preautorizzato sulla tua carta. Non si tratta ancora dell’addebito definitivo.`;
  if (
    receipt.method === 'wallet' &&
    receipt.pendingStatus === 'accettata'
  ) return {
    title: 'Richiesta confermata',
    message: payment + '\n\nLa richiesta di corsa risulta accettata.',
  };

  if (!isPopbusPayment(ride)) return {
    title: 'Richiesta inviata',
    message: `${payment}\n\nLa richiesta di corsa è in attesa di accettazione dell’autista. Riceverai una notifica quando sarà confermata.`,
  };
  const deadline = receipt.confirmationDeadline ? new Date(receipt.confirmationDeadline) : null;
  return {
    title: 'Richiesta PopBus in formazione',
    message: `${payment}\n\n${ride.punti_da_confermare ? "I punti di incontro sono in attesa di verifica." : "La richiesta è stata registrata."} La corsa non è ancora confermata: riceverai la notifica di conferma al raggiungimento della soglia di attivazione e dopo l’accettazione dell’autista.${deadline && Number.isFinite(deadline.getTime()) ? `\n\nConferma entro il ${deadline.toLocaleString('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}. Se la corsa non viene confermata entro questo termine, la richiesta scade.` : ''}`,
  };
}

export const POPBUS_DEADLINE_HOURS = [48, 24, 6] as const;
export function confirmationDeadline(start: unknown, hours: number, now = Date.now()): Date | null {
  if (!POPBUS_DEADLINE_HOURS.some(value => value === hours) || !start) return null;
  const date = new Date(String(start));
  const deadline = new Date(date.getTime() - hours * 3600000);
  return Number.isFinite(deadline.getTime()) && deadline.getTime() > now ? deadline : null;
}
