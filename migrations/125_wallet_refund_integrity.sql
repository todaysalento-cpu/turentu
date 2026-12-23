
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.transazioni_wallet
IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $$
BEGIN
    IF EXISTS (
        SELECT riferimento_id
        FROM public.transazioni_wallet
        WHERE tipo = 'pagamento_corsa'
        GROUP BY riferimento_id
        HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION
            'WALLET_EXISTING_DUPLICATE_DEBIT';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.transazioni_wallet
        WHERE tipo = 'pagamento_corsa'
          AND (
              riferimento_id IS NULL
              OR length(trim(riferimento_id)) = 0
              OR utente_id IS NULL
              OR importo::text IN (
                  'NaN','Infinity','-Infinity'
              )
              OR importo >= 0
              OR importo <> round(importo,2)
          )
    ) THEN
        RAISE EXCEPTION
            'WALLET_EXISTING_INVALID_DEBIT';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.transazioni_wallet
        WHERE tipo = 'RIMBORSO_CORSA'
    ) THEN
        RAISE EXCEPTION
            'WALLET_EXISTING_REFUNDS_REQUIRE_REVIEW';
    END IF;
END;
$$;

CREATE UNIQUE INDEX wallet_ride_debit_unique_idx
ON public.transazioni_wallet (riferimento_id)
WHERE tipo = 'pagamento_corsa';

CREATE UNIQUE INDEX wallet_ride_refund_unique_idx
ON public.transazioni_wallet (riferimento_id)
WHERE tipo = 'RIMBORSO_CORSA';

ALTER TABLE public.transazioni_wallet
ADD CONSTRAINT wallet_ride_movement_integrity_chk
CHECK (
    tipo NOT IN (
        'pagamento_corsa',
        'RIMBORSO_CORSA'
    )
    OR (
        utente_id IS NOT NULL
        AND riferimento_id IS NOT NULL
        AND length(trim(riferimento_id)) > 0
        AND importo::text NOT IN (
            'NaN','Infinity','-Infinity'
        )
        AND importo = round(importo,2)
        AND (
            (tipo = 'pagamento_corsa' AND importo < 0)
            OR
            (tipo = 'RIMBORSO_CORSA' AND importo > 0)
        )
    )
);

CREATE FUNCTION public.wallet_ride_refund_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    original_debit record;
BEGIN

    IF NEW.tipo <> 'RIMBORSO_CORSA' THEN
        RETURN NEW;
    END IF;

    IF current_setting('transaction_isolation')
       <> 'read committed' THEN
        RAISE EXCEPTION
            'WALLET_REFUND_ISOLATION_UNSUPPORTED'
            USING ERRCODE = '25000';
    END IF;

    SELECT id, utente_id, importo
    INTO original_debit
    FROM public.transazioni_wallet
    WHERE tipo = 'pagamento_corsa'
      AND riferimento_id = NEW.riferimento_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'WALLET_REFUND_DEBIT_NOT_FOUND'
            USING ERRCODE = '23514';
    END IF;

    IF original_debit.utente_id
       IS DISTINCT FROM NEW.utente_id THEN
        RAISE EXCEPTION
            'WALLET_REFUND_OWNER_CONFLICT'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.importo
       IS DISTINCT FROM -original_debit.importo THEN
        RAISE EXCEPTION
            'WALLET_REFUND_AMOUNT_CONFLICT'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER wallet_ride_refund_guard_trg
BEFORE INSERT
ON public.transazioni_wallet
FOR EACH ROW
EXECUTE FUNCTION public.wallet_ride_refund_guard();

COMMIT;
