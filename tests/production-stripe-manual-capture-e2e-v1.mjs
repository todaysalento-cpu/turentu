import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';

const key = process.env.STRIPE_SECRET_KEY || '';

assert.ok(
  key.startsWith('sk_test_'),
  'BLOCCO: STRIPE LIVE VIETATO'
);

const stripe = new Stripe(key, {
  timeout: 15000,
  maxNetworkRetries: 0
});

const webhookId = 'we_1UXKbDEVCTpFHY21nGGcQIa2';
const runId = randomUUID();
const amountCents = 5000;

let paymentIntentId = null;
let checks = 0;
let restoreWebhook = false;

function pass(message) {
  console.log(`PASS ${++checks} - ${message}`);
}

try {
  const balance = await stripe.balance.retrieve();
  assert.equal(balance.livemode, false);

  const webhook = await stripe.webhookEndpoints.retrieve(
    webhookId
  );

  assert.equal(webhook.livemode, false);
  assert.equal(
    webhook.url,
    'https://turentu.onrender.com/webhook-stripe'
  );

  restoreWebhook = true;

  assert.equal(webhook.status, 'disabled');

  pass('Stripe TEST e webhook isolato');

  const endpoints = await stripe.webhookEndpoints.list({
    limit: 100
  });

  assert.equal(endpoints.has_more, false);

  assert.ok(
    endpoints.data.every(w => w.status === 'disabled'),
    'Altri webhook attivi'
  );

  pass('Nessun webhook ordinario attivo');

  const intent = await stripe.paymentIntents.create({
    amount: amountCents,
    currency: 'eur',
    capture_method: 'manual',
    payment_method_types: ['card'],
    metadata: {
      tipo: 'RC1_ISOLATED_MANUAL_CAPTURE_TEST',
      test_suite: 'RC1_MANUAL_CAPTURE_E2E',
      run_id: runId
    }
  }, {
    idempotencyKey: `rc1-create-${runId}`
  });

  paymentIntentId = intent.id;

  assert.equal(intent.livemode, false);
  assert.equal(intent.amount, amountCents);
  assert.equal(intent.capture_method, 'manual');

  pass('PaymentIntent manuale creato');

  const authorized = await stripe.paymentIntents.confirm(
    paymentIntentId,
    { payment_method: 'pm_card_visa' },
    { idempotencyKey: `rc1-confirm-${runId}` }
  );

  assert.equal(authorized.livemode, false);
  assert.equal(authorized.status, 'requires_capture');

  pass('Preautorizzazione riuscita');

  assert.equal(
    authorized.amount_capturable,
    amountCents
  );

  pass('Importo catturabile esatto');

  assert.equal(authorized.amount_received, 0);

  pass('Nessun incasso prima della cattura');

  const captureKey = `rc1-capture-${runId}`;

  const captured = await stripe.paymentIntents.capture(
    paymentIntentId,
    { amount_to_capture: amountCents },
    { idempotencyKey: captureKey }
  );

  assert.equal(captured.livemode, false);
  assert.equal(captured.status, 'succeeded');
  assert.equal(captured.amount_received, amountCents);

  pass('Cattura manuale riuscita');

  assert.equal(captured.amount_capturable, 0);

  pass('Autorizzazione residua pari a zero');

  const replay = await stripe.paymentIntents.capture(
    paymentIntentId,
    { amount_to_capture: amountCents },
    { idempotencyKey: captureKey }
  );

  assert.equal(replay.id, captured.id);
  assert.equal(replay.status, 'succeeded');
  assert.equal(replay.amount_received, amountCents);
  assert.equal(replay.latest_charge, captured.latest_charge);

  pass('Replay idempotente della cattura');

  const verified = await stripe.paymentIntents.retrieve(
    paymentIntentId
  );

  assert.equal(verified.status, 'succeeded');
  assert.equal(verified.amount_received, amountCents);
  assert.equal(verified.amount_capturable, 0);

  pass('Incasso finale verificato');

  const charges = await stripe.charges.list({
    payment_intent: paymentIntentId,
    limit: 100
  });

  assert.equal(charges.has_more, false);
  assert.equal(charges.data.length, 1);

  const charge = charges.data[0];

  assert.equal(charge.livemode, false);
  assert.equal(charge.captured, true);
  assert.equal(charge.amount_captured, amountCents);

  pass('Un solo addebito Stripe TEST');

  const commissionCents = Math.round(amountCents * 0.15);
  const operatorCents = amountCents - commissionCents;

  assert.equal(commissionCents, 750);
  assert.equal(operatorCents, 4250);

  pass('Quadratura teorica commissioni 15/85');

  console.table({
    paymentIntentId,
    chargeId: charge.id,
    authorizedEUR: amountCents / 100,
    capturedEUR: verified.amount_received / 100,
    additionalCaptureEUR: 0,
    commissionEUR: commissionCents / 100,
    operatorEUR: operatorCents / 100,
    stripeLiveMode: false
  });

  console.log('MANUAL CAPTURE E2E: 12/12 PASS');

} catch (error) {
  console.error('MANUAL CAPTURE E2E FAILED', {
    code: error.code,
    message: error.message,
    paymentIntentId
  });

  process.exitCode = 1;

} finally {
  if (paymentIntentId && restoreWebhook) {
    try {
      const current = await stripe.paymentIntents.retrieve(
        paymentIntentId
      );

      assert.equal(current.livemode, false);

      if ([
        'requires_capture',
        'requires_payment_method',
        'requires_confirmation',
        'requires_action'
      ].includes(current.status)) {
        await stripe.paymentIntents.cancel(
          paymentIntentId,
          {},
          { idempotencyKey: `rc1-cleanup-${runId}` }
        );

        console.log('AUTORIZZAZIONE TEST RESIDUA ANNULLATA');
      }

    } catch (error) {
      console.error('TEST CLEANUP FAILED', error.message);
      process.exitCode = 1;
    }
  }

  if (restoreWebhook) {
    try {
      const restored = await stripe.webhookEndpoints.update(
        webhookId,
        { disabled: false }
      );

      assert.equal(restored.livemode, false);
      assert.equal(restored.status, 'enabled');

      const verified = await stripe.webhookEndpoints.retrieve(
        webhookId
      );

      assert.equal(verified.status, 'enabled');

      console.log('STRIPE TEST WEBHOOK RESTORED PASS');

    } catch (error) {
      console.error(
        'ATTENZIONE: RIPRISTINARE MANUALMENTE IL WEBHOOK',
        error.message
      );

      process.exitCode = 1;
    }
  }

  console.log('NESSUNA CONNESSIONE DATABASE');
  console.log('NESSUN ADDEBITO REALE');
}