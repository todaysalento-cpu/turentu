
/**
 * PRODUCTION_WALLET_SETTLEMENT_V1
 *
 * Verifica finanziaria corse private Wallet.
 * Nessun nuovo addebito.
 * Nessuna chiamata Stripe.
 * Nessuna modifica contabile.
 *
 * Richiede una transazione READ COMMITTED.
 */

function fail(code) {
  throw Object.assign(new Error(code), {
    code,
    status:409
  });
}

function toCents(value) {

  const raw = String(value ?? '');

  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    fail('WALLET_SETTLEMENT_INVALID_AMOUNT');
  }

  const [whole,fraction=''] = raw.split('.');

  const cents =
    BigInt(whole)*100n +
    BigInt(fraction.padEnd(2,'0'));

  if (
    cents <= 0n ||
    cents > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    fail('WALLET_SETTLEMENT_INVALID_AMOUNT');
  }

  return Number(cents);
}

export async function inspectPrivateWalletSettlementTx(
  client,
  {
    pagamentoId,
    prenotazioneId,
    corsaId
  }
) {

  const isolation = await client.query(
    'SHOW transaction_isolation'
  );

  if (
    isolation.rows[0].transaction_isolation
      !== 'read committed'
  ) {
    fail('WALLET_SETTLEMENT_ISOLATION_UNSUPPORTED');
  }

  const paymentResult = await client.query(`
    SELECT
      p.id,
      p.importo,
      p.stato,
      p.currency,
      p.stripe_payment_intent,
      p.prenotazione_id,
      p.corsa_id,
      pr.cliente_id,
      pr.prezzo_totale,
      pr.ar_group_id,
      pr.ar_tratta,
      c.tipo_corsa
    FROM public.pagamenti p
    JOIN public.prenotazioni pr
      ON pr.id = p.prenotazione_id
     AND pr.corsa_id = p.corsa_id
    JOIN public.corse c
      ON c.id = p.corsa_id
    WHERE p.id = $1
      AND pr.id = $2
      AND c.id = $3
    FOR UPDATE OF p,pr NOWAIT
  `,[
    pagamentoId,
    prenotazioneId,
    corsaId
  ]);

  if(paymentResult.rowCount !== 1) {
    fail('WALLET_SETTLEMENT_PAYMENT_NOT_FOUND');
  }

  const payment = paymentResult.rows[0];

  if(
    payment.tipo_corsa !== 'privata' ||
    payment.ar_group_id != null ||
    payment.ar_tratta != null
  ) {
    fail('WALLET_SETTLEMENT_UNSUPPORTED_SERVICE');
  }

  if(
    !['autorizzazione','pagato'].includes(
      payment.stato
    )
  ) {
    fail('WALLET_SETTLEMENT_PAYMENT_STATE');
  }

  if(
    payment.currency != null &&
    payment.currency !== 'eur'
  ) {
    fail('WALLET_SETTLEMENT_CURRENCY_CONFLICT');
  }

  const intent = String(
    payment.stripe_payment_intent ?? ''
  );

  if(!intent.startsWith('wallet_')) {
    fail('WALLET_SETTLEMENT_INVALID_REFERENCE');
  }

  const ref = intent.slice(7);

  if(
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(ref)
  ) {
    fail('WALLET_SETTLEMENT_INVALID_REFERENCE');
  }

  const pendingResult = await client.query(`
    SELECT
      id,
      cliente_id,
      corsa_id,
      stato,
      prezzo,
      tipo_corsa,
      payment_intent_id,
      request_id,
      ar_group_id,
      ar_tratta,
      ar_vincolata
    FROM public.pending
    WHERE request_id = $1::uuid
       OR payment_intent_id = $2
    FOR UPDATE NOWAIT
  `,[ref,intent]);

  if(pendingResult.rowCount !== 1) {
    fail('WALLET_SETTLEMENT_PENDING_CONFLICT');
  }

  const pending = pendingResult.rows[0];

  if(
    String(pending.cliente_id)
      !== String(payment.cliente_id) ||
    String(pending.corsa_id)
      !== String(corsaId) ||
    pending.payment_intent_id !== intent ||
    String(pending.request_id) !== ref
  ) {
    fail('WALLET_SETTLEMENT_OWNERSHIP_CONFLICT');
  }

  if(
    pending.stato !== 'accettata' ||
    pending.tipo_corsa !== 'privata' ||
    pending.ar_group_id != null ||
    pending.ar_tratta != null ||
    pending.ar_vincolata === true
  ) {
    fail('WALLET_SETTLEMENT_PENDING_STATE');
  }

  const owner = await client.query(`
    SELECT id
    FROM public.utente
    WHERE id = $1
    FOR UPDATE NOWAIT
  `,[payment.cliente_id]);

  if(owner.rowCount !== 1) {
    fail('WALLET_SETTLEMENT_OWNER_NOT_FOUND');
  }

  const movements = await client.query(`
    SELECT id,utente_id,tipo,importo
    FROM public.transazioni_wallet
    WHERE riferimento_id = $1
      AND tipo IN (
        'pagamento_corsa',
        'RIMBORSO_CORSA'
      )
  `,[ref]);

  const debits = movements.rows.filter(
    row => row.tipo === 'pagamento_corsa'
  );

  const refunds = movements.rows.filter(
    row => row.tipo === 'RIMBORSO_CORSA'
  );

  if(debits.length !== 1) {
    fail('WALLET_SETTLEMENT_DEBIT_CONFLICT');
  }

  if(refunds.length !== 0) {
    fail('WALLET_SETTLEMENT_ALREADY_REFUNDED');
  }

  const debit = debits[0];

  if(
    String(debit.utente_id)
      !== String(payment.cliente_id)
  ) {
    fail('WALLET_SETTLEMENT_DEBIT_OWNER_CONFLICT');
  }

  const rawDebit = String(debit.importo);

  if(!rawDebit.startsWith('-')) {
    fail('WALLET_SETTLEMENT_INVALID_DEBIT');
  }

  const amountInCents = toCents(
    rawDebit.slice(1)
  );

  if(
    toCents(payment.importo) !== amountInCents ||
    toCents(pending.prezzo) !== amountInCents ||
    toCents(payment.prezzo_totale) !== amountInCents
  ) {
    fail('WALLET_SETTLEMENT_AMOUNT_CONFLICT');
  }

  return {
    success:true,
    pagamentoId:payment.id,
    prenotazioneId,
    corsaId,
    clienteId:payment.cliente_id,
    pendingId:pending.id,
    debitId:debit.id,
    referenceId:ref,
    amountInCents,
    importoFinale:amountInCents/100,
    alreadyPaid:payment.stato === 'pagato'
  };
}
