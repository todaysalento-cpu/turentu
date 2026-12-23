
import {
  refundPrivatePendingWalletTx
} from './wallet-refund.service.js';

import {
  runTransactionWithRetry
} from './transaction-retry.service.js';

// PRODUCTION_WALLET_EXPIRY_V3

export async function cleanupExpiredWallet(pool) {

  if(!pool || typeof pool.connect !== 'function'){
    throw new Error('WALLET_EXPIRY_POOL_REQUIRED');
  }

  const { rows: walletExpired } = await pool.query(`
    SELECT id
    FROM public.pending
    WHERE expires_at <= NOW()
      AND stato = 'pending'
      AND tipo_corsa = 'privata'
      AND ar_vincolata IS NOT TRUE
      AND ar_group_id IS NULL
      AND left(payment_intent_id,7) = 'wallet_'
    ORDER BY expires_at,id
    LIMIT 100
  `);

  let walletRefunded = 0;

  for (const { id } of walletExpired) {
    try {
      const result = await runTransactionWithRetry(
        pool,
        client => refundPrivatePendingWalletTx(
          client,id,'expired'
        )
      );

      if (!result.alreadyRefunded) {
        walletRefunded++;

        console.log(
          '[WALLET EXPIRY REFUNDED]',
          id,
          result.refundId
        );
      }
    } catch (error) {
      console.error(
        '[WALLET EXPIRY REQUIRES REVIEW]',
        id,
        error.code ?? error.name
      );
    }
  }


  const summary = {
    scanned:walletExpired.length,
    refunded:walletRefunded
  };

  if(summary.scanned>0){
    console.log('[WALLET EXPIRY SUMMARY]',summary);
  }

  return summary;
}
