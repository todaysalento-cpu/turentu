
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.pending,
           public.transazioni_wallet
IN ACCESS EXCLUSIVE MODE NOWAIT;

CREATE FUNCTION public.pending_wallet_financial_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    protected_wallet boolean;
    refunded boolean;
BEGIN

    protected_wallet :=
        COALESCE(
            left(OLD.payment_intent_id,7) = 'wallet_',
            false
        )
        OR EXISTS (
            SELECT 1
            FROM public.transazioni_wallet
            WHERE tipo = 'pagamento_corsa'
              AND riferimento_id = OLD.request_id::text
        );

    IF NOT protected_wallet THEN
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;

        RETURN NEW;
    END IF;

    IF current_setting('transaction_isolation')
       <> 'read committed' THEN
        RAISE EXCEPTION
            'PENDING_WALLET_ISOLATION_UNSUPPORTED'
            USING ERRCODE = '25000';
    END IF;

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'PENDING_WALLET_HISTORY_PROTECTED'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.cliente_id IS DISTINCT FROM OLD.cliente_id
       OR NEW.request_id IS DISTINCT FROM OLD.request_id
       OR NEW.payment_intent_id
          IS DISTINCT FROM OLD.payment_intent_id
       OR NEW.prezzo IS DISTINCT FROM OLD.prezzo
       OR NEW.tipo_corsa IS DISTINCT FROM OLD.tipo_corsa
       OR NEW.ar_group_id IS DISTINCT FROM OLD.ar_group_id
       OR NEW.ar_tratta IS DISTINCT FROM OLD.ar_tratta
       OR NEW.ar_vincolata IS DISTINCT FROM OLD.ar_vincolata
    THEN
        RAISE EXCEPTION
            'PENDING_WALLET_IDENTITY_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.corsa_id IS NOT NULL
       AND NEW.corsa_id IS DISTINCT FROM OLD.corsa_id
    THEN
        RAISE EXCEPTION
            'PENDING_WALLET_RIDE_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.transazioni_wallet
        WHERE tipo = 'RIMBORSO_CORSA'
          AND riferimento_id = OLD.request_id::text
          AND utente_id = OLD.cliente_id
    )
    INTO refunded;

    IF refunded THEN

        IF NEW.stato IS DISTINCT FROM 'rifiutata'
           OR NEW.corsa_id IS DISTINCT FROM OLD.corsa_id
        THEN
            RAISE EXCEPTION
                'PENDING_WALLET_ALREADY_REFUNDED'
                USING ERRCODE = '55000';
        END IF;

    END IF;

    IF NEW.stato IS DISTINCT FROM OLD.stato THEN

        IF OLD.stato = 'pending'
           AND NEW.stato = 'accettata'
        THEN

            IF OLD.expires_at <= clock_timestamp() THEN
                RAISE EXCEPTION
                    'PENDING_WALLET_EXPIRED'
                    USING ERRCODE = '55000';
            END IF;

        ELSIF OLD.stato = 'pending'
              AND NEW.stato = 'rifiutata'
        THEN

            IF NOT refunded THEN
                RAISE EXCEPTION
                    'PENDING_WALLET_REFUND_REQUIRED'
                    USING ERRCODE = '55000';
            END IF;

        ELSE

            RAISE EXCEPTION
                'PENDING_WALLET_TRANSITION_BLOCKED'
                USING ERRCODE = '55000';

        END IF;

    END IF;

    IF NEW.corsa_id IS DISTINCT FROM OLD.corsa_id
       AND NEW.stato IS DISTINCT FROM 'accettata'
    THEN
        RAISE EXCEPTION
            'PENDING_WALLET_RIDE_STATE_CONFLICT'
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;

END;
$$;

CREATE TRIGGER pending_wallet_financial_guard_trg
BEFORE UPDATE OR DELETE
ON public.pending
FOR EACH ROW
EXECUTE FUNCTION public.pending_wallet_financial_guard();

CREATE FUNCTION public.pending_wallet_truncate_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

    RAISE EXCEPTION
        'PENDING_FINANCIAL_TRUNCATE_BLOCKED'
        USING ERRCODE = '55000';

END;
$$;

CREATE TRIGGER pending_wallet_truncate_guard_trg
BEFORE TRUNCATE
ON public.pending
FOR EACH STATEMENT
EXECUTE FUNCTION public.pending_wallet_truncate_guard();

COMMIT;
