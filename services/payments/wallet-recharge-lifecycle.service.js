
import {assertLaunchEnabled} from '../production-guard/commercial-launch.service.js';
import {randomUUID} from 'node:crypto';

import {
  decimalToCents
} from './money.service.js';

import {
  lockActiveAccountTx,
  lockCommercialAccountTx
} from '../auth/active-account-lock.service.js';

// WALLET_RECHARGE_LIFECYCLE_V1

function deny(code,status=409){
  throw Object.assign(
    new Error(code),
    {code,status}
  );
}

function uuid(value){

  if(
    typeof value!=='string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  ){
    deny('RECHARGE_KEY_INVALID',400);
  }

  return value.toLowerCase();
}

export function parseRechargeAmount(value){

  if(
    !['string','number'].includes(typeof value) ||
    !/^[0-9]+(?:\.[0-9]{1,2})?$/.test(String(value))
  ){
    deny('RECHARGE_AMOUNT_INVALID',400);
  }

  let cents;

  try{
    cents=decimalToCents(String(value));
  }catch{
    deny('RECHARGE_AMOUNT_INVALID',400);
  }

  if(cents<50 || cents>99999999){
    deny('RECHARGE_AMOUNT_INVALID',400);
  }

  return cents;
}

export async function prepareWalletRechargeTx(
  client,{userId,key,amountCents}
){

  key=uuid(key);

  if(
    !Number.isSafeInteger(amountCents) ||
    amountCents<50 ||
    amountCents>99999999
  ){
    deny('RECHARGE_AMOUNT_INVALID',400);
  }

  await lockCommercialAccountTx(client,userId);

  const inserted=await client.query(`
    INSERT INTO public.wallet_ricariche (
      id,
      utente_id,
      idempotency_key,
      importo_cents
    )
    VALUES ($1,$2,$3,$4)
    ON CONFLICT (
      utente_id,idempotency_key
    ) DO NOTHING
    RETURNING *
  `,[
    randomUUID(),
    userId,
    key,
    amountCents
  ]);

  if(inserted.rowCount===1){
    assertLaunchEnabled('WALLET_RECHARGE_ENABLED');

    return {
      record:inserted.rows[0],
      replay:false
    };
  }

  const existing=await client.query(`
    SELECT *
    FROM public.wallet_ricariche
    WHERE utente_id=$1
      AND idempotency_key=$2
    FOR UPDATE NOWAIT
  `,[userId,key]);

  if(existing.rowCount!==1){
    deny('RECHARGE_REGISTRY_CONFLICT');
  }

  const record=existing.rows[0];

  if(Number(record.importo_cents)!==amountCents){
    deny('RECHARGE_IDEMPOTENCY_CONFLICT');
  }

  return {
    record,
    replay:true
  };
}

function validateIntent(record,intent){

  if(
    typeof intent?.id!=='string' ||
    !/^pi_[A-Za-z0-9_]+$/.test(intent.id)
  ){
    deny('RECHARGE_INTENT_INVALID');
  }

  if(
    intent.currency!=='eur' ||
    intent.amount!==Number(record.importo_cents) ||
    intent.metadata?.tipo!=='RICARICA_WALLET' ||
    intent.metadata?.clienteId!==String(record.utente_id) ||
    intent.metadata?.ricarica_id!==String(record.id)
  ){
    deny('RECHARGE_INTENT_CONFLICT');
  }

  if(
    record.stripe_payment_intent!==null &&
    record.stripe_payment_intent!==intent.id
  ){
    deny('RECHARGE_INTENT_CONFLICT');
  }
}

export async function bindWalletRechargeIntentTx(
  client,{userId,rechargeId,intent}
){

  rechargeId=uuid(rechargeId);

  await lockActiveAccountTx(client,userId);

  const found=await client.query(`
    SELECT *
    FROM public.wallet_ricariche
    WHERE id=$1
      AND utente_id=$2
    FOR UPDATE NOWAIT
  `,[rechargeId,userId]);

  if(found.rowCount!==1){
    deny('RECHARGE_NOT_FOUND',404);
  }

  const record=found.rows[0];

  validateIntent(record,intent);

  if(
    record.stripe_payment_intent===intent.id &&
    ['in_attesa','accreditata'].includes(record.stato)
  ){
    return record;
  }

  if(
    !['in_creazione','da_riconciliare']
      .includes(record.stato)
  ){
    deny('RECHARGE_STATE_CONFLICT');
  }

  const updated=await client.query(`
    UPDATE public.wallet_ricariche
    SET stripe_payment_intent=$2,
        stato='in_attesa'
    WHERE id=$1
    RETURNING *
  `,[rechargeId,intent.id]);

  if(updated.rowCount!==1){
    deny('RECHARGE_REGISTRY_CONFLICT');
  }

  return updated.rows[0];
}

export async function completeWalletRechargeTx(
  client,{userId,intent}
){

  const rechargeId=uuid(
    intent?.metadata?.ricarica_id
  );

  await lockActiveAccountTx(client,userId);

  const found=await client.query(`
    SELECT *
    FROM public.wallet_ricariche
    WHERE id=$1
      AND utente_id=$2
    FOR UPDATE NOWAIT
  `,[rechargeId,userId]);

  if(found.rowCount!==1){
    deny('RECHARGE_NOT_FOUND',404);
  }

  const record=found.rows[0];

  validateIntent(record,intent);

  if(
    intent.status!=='succeeded' ||
    intent.amount_received!==intent.amount
  ){
    deny('RECHARGE_NOT_COMPLETED');
  }

  if(
    record.stripe_payment_intent!==intent.id
  ){
    deny('RECHARGE_INTENT_NOT_BOUND');
  }

  if(
    !['in_attesa','da_riconciliare','accreditata']
      .includes(record.stato)
  ){
    deny('RECHARGE_STATE_CONFLICT');
  }

  const credit=await client.query(`
    SELECT id
    FROM public.transazioni_wallet
    WHERE utente_id=$1
      AND tipo='RICARICA_WALLET'
      AND riferimento_id=$2
      AND importo*100=$3::bigint
  `,[
    userId,
    intent.id,
    record.importo_cents
  ]);

  if(credit.rowCount!==1){
    deny('RECHARGE_CREDIT_NOT_FOUND');
  }

  if(record.stato==='accreditata'){
    return {
      record,
      alreadyCompleted:true
    };
  }

  const updated=await client.query(`
    UPDATE public.wallet_ricariche
    SET stato='accreditata'
    WHERE id=$1
    RETURNING *
  `,[rechargeId]);

  if(updated.rowCount!==1){
    deny('RECHARGE_REGISTRY_CONFLICT');
  }

  return {
    record:updated.rows[0],
    alreadyCompleted:false
  };
}
