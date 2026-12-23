import { creditWalletRecharge } from './wallet-recharge.service.js';
import { registerStripeAnomaly } from './stripe-anomaly.service.js';

// PRODUCTION_WALLET_V1
export function classifyWalletRegistryError(error){

  if(error?.code==='23505' &&
     error.message==='GLOBAL_PI_OWNER_CONFLICT'){
    return 'GLOBAL_PI_OWNER_CONFLICT';
  }

  if(error?.code==='23514' &&
     error.message==='GLOBAL_PI_INVALID_WALLET_REFERENCE'){
    return 'GLOBAL_PI_INVALID_WALLET_REFERENCE';
  }

  if(error?.code==='23514' &&
     error.message==='GLOBAL_PI_INVALID_WALLET_AMOUNT'){
    return 'GLOBAL_PI_INVALID_WALLET_AMOUNT';
  }

  return null;

}

const businessErrors=new Set([
  'INVALID_RECHARGE_TYPE',
  'INVALID_RECHARGE_USER',
  'RECHARGE_OWNER_MISMATCH',
  'RECHARGE_NOT_COMPLETED',
  'INVALID_RECHARGE_AMOUNT',
  'RECHARGE_USER_UNAVAILABLE',
  'RECHARGE_OWNERSHIP_CONFLICT',
  'RECHARGE_KEY_INVALID',
  'RECHARGE_NOT_FOUND',
  'RECHARGE_INTENT_INVALID',
  'RECHARGE_INTENT_CONFLICT',
  'RECHARGE_INTENT_NOT_BOUND',
  'RECHARGE_STATE_CONFLICT',
  'RECHARGE_CREDIT_NOT_FOUND',
  'RECHARGE_REGISTRY_CONFLICT',
  'ACCOUNT_UNAVAILABLE',
  'STRIPE_MODE_MISMATCH'
]);

export async function reconcileWalletRecharge(client,intent) {
  await client.query('SAVEPOINT wallet_reconciliation');
  try {
    const result=await creditWalletRecharge(client,intent);
    await client.query('RELEASE SAVEPOINT wallet_reconciliation');
    return {status:result.alreadyCredited?'already_credited':'credited',...result};
  } catch(error) {
    await client.query('ROLLBACK TO SAVEPOINT wallet_reconciliation');
    await client.query('RELEASE SAVEPOINT wallet_reconciliation');
    const code=classifyWalletRegistryError(error) ||
      (businessErrors.has(error.code)?error.code:null);

    if(!code) throw error;

    await registerStripeAnomaly(client,intent,code);

    return {status:'anomaly',success:false,code};
  }
}
