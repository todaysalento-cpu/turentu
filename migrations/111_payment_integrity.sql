BEGIN;

CREATE UNIQUE INDEX wallet_stripe_recharge_unique_idx
ON public.transazioni_wallet (riferimento_id)
WHERE tipo = 'RICARICA_WALLET' AND riferimento_id IS NOT NULL;

COMMIT;
