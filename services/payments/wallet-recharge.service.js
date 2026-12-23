
import {
  bindWalletRechargeIntentTx,
  completeWalletRechargeTx
} from './wallet-recharge-lifecycle.service.js';

// WALLET_RECHARGE_ATOMIC_V1

import {centsToDecimal,decimalToCents} from './money.service.js';
import { getWalletBalance } from './wallet-balance.service.js';
function deny(code,status=409) {
  throw Object.assign(new Error(code),{code,status});
}

export async function creditWalletRecharge(client,intent,expectedUserId=null) {
  if (!intent || typeof intent.id !== 'string' || !intent.id.startsWith('pi_')) deny('INVALID_PAYMENT_INTENT',400);
  // STRIPE_LIVE_MODE_GUARD_V1
  const stripeKey=process.env.STRIPE_SECRET_KEY || '';

  if(
    stripeKey.startsWith('sk_live_') &&
    intent.livemode!==true
  ){
    deny('STRIPE_MODE_MISMATCH',409);
  }

  if(
    stripeKey.startsWith('sk_test_') &&
    intent.livemode!==false
  ){
    deny('STRIPE_MODE_MISMATCH',409);
  }

  if(
    !stripeKey.startsWith('sk_live_') &&
    !stripeKey.startsWith('sk_test_')
  ){
    deny('STRIPE_MODE_UNCONFIGURED',503);
  }

  if (intent.metadata?.tipo !== 'RICARICA_WALLET') deny('INVALID_RECHARGE_TYPE',403);
  const userId=Number(intent.metadata?.clienteId);
  if (!Number.isSafeInteger(userId) || userId<=0 || String(userId)!==String(intent.metadata.clienteId)) deny('INVALID_RECHARGE_USER',403);
  if (expectedUserId!==null && String(expectedUserId)!==String(userId)) deny('RECHARGE_OWNER_MISMATCH',403);
  if (intent.status!=='succeeded') deny('RECHARGE_NOT_COMPLETED',400);
  if (intent.currency!=='eur' || !Number.isSafeInteger(intent.amount_received) || intent.amount_received<=0 || intent.amount!==intent.amount_received) deny('INVALID_RECHARGE_AMOUNT',403);
  const amount=centsToDecimal(intent.amount_received);
  const user=await client.query('SELECT id,eliminato_il FROM public.utente WHERE id=$1 FOR UPDATE',[userId]);
  if (user.rowCount!==1 || user.rows[0].eliminato_il!==null) deny('RECHARGE_USER_UNAVAILABLE');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[intent.id]);
  const existing=await client.query('SELECT id,utente_id,importo,tipo FROM public.transazioni_wallet WHERE riferimento_id=$1',[intent.id]);
  let transactionId;
  let alreadyCredited=false;
  if (existing.rowCount) {
    const r=existing.rows[0];
    if (existing.rowCount!==1 || Number(r.utente_id)!==userId || r.tipo!=='RICARICA_WALLET' || decimalToCents(r.importo)!==intent.amount_received) deny('RECHARGE_OWNERSHIP_CONFLICT');
    transactionId=r.id;
    alreadyCredited=true;
  } else {
    const inserted=await client.query('INSERT INTO public.transazioni_wallet (utente_id,importo,tipo,riferimento_id) VALUES ($1,$2,$3,$4) RETURNING id',[userId,amount,'RICARICA_WALLET',intent.id]);
    transactionId=inserted.rows[0].id;
  }
  // WALLET_RECHARGE_ATOMIC_V1

  if(
    Object.prototype.hasOwnProperty.call(
      intent.metadata,'ricarica_id'
    )
  ){

    await bindWalletRechargeIntentTx(client,{
      userId,
      rechargeId:intent.metadata.ricarica_id,
      intent
    });

    await completeWalletRechargeTx(client,{
      userId,
      intent
    });
  }

  // WALLET_RECHARGE_BALANCE_V1897B
  const balance=await getWalletBalance(client,userId);
  return {success:true,transactionId,alreadyCredited,nuovo_saldo:balance.availableCents/100,saldo_contabile:balance.balanceCents/100,saldo_riservato:balance.reservedCents/100,saldo_disponibile:balance.availableCents/100,integrita_saldo:!balance.overdrawn};
}
