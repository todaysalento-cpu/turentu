
BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE public.wallet_ricariche (

    id uuid PRIMARY KEY,

    utente_id integer NOT NULL
        REFERENCES public.utente(id)
        ON DELETE RESTRICT,

    idempotency_key uuid NOT NULL,

    importo_cents bigint NOT NULL
        CHECK (
            importo_cents > 0
            AND importo_cents <= 99999999
        ),

    currency text NOT NULL DEFAULT 'eur'
        CHECK (currency = 'eur'),

    stripe_payment_intent text UNIQUE
        CHECK (
            stripe_payment_intent IS NULL
            OR stripe_payment_intent
                ~ '^pi_[A-Za-z0-9_]+$'
        ),

    stato text NOT NULL DEFAULT 'in_creazione'
        CHECK (
            stato IN (
                'in_creazione',
                'in_attesa',
                'accreditata',
                'annullata',
                'da_riconciliare',
                'rimborsata'
            )
        ),

    created_at timestamptz NOT NULL DEFAULT now(),

    updated_at timestamptz NOT NULL DEFAULT now(),

    UNIQUE (utente_id, idempotency_key),

    CHECK (
        stato NOT IN (
            'in_attesa',
            'accreditata',
            'rimborsata'
        )
        OR stripe_payment_intent IS NOT NULL
    )
);

CREATE INDEX wallet_ricariche_open_idx
ON public.wallet_ricariche (utente_id, stato)
WHERE stato IN (
    'in_creazione',
    'in_attesa',
    'da_riconciliare'
);

CREATE FUNCTION public.wallet_ricariche_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    account_deleted timestamptz;
BEGIN

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'WALLET_RECHARGE_HISTORY_PROTECTED'
            USING ERRCODE = '55000';
    END IF;

    IF current_setting('transaction_isolation')
        <> 'read committed'
    THEN
        RAISE EXCEPTION
            'WALLET_RECHARGE_ISOLATION_UNSUPPORTED'
            USING ERRCODE = '25000';
    END IF;

    IF TG_OP = 'INSERT' THEN

        SELECT eliminato_il
        INTO account_deleted
        FROM public.utente
        WHERE id = NEW.utente_id
        FOR UPDATE NOWAIT;

        IF NOT FOUND OR account_deleted IS NOT NULL THEN
            RAISE EXCEPTION
                'WALLET_RECHARGE_USER_UNAVAILABLE'
                USING ERRCODE = '23514';
        END IF;

        IF NEW.stato <> 'in_creazione'
            OR NEW.stripe_payment_intent IS NOT NULL
        THEN
            RAISE EXCEPTION
                'WALLET_RECHARGE_INVALID_INITIAL_STATE'
                USING ERRCODE = '23514';
        END IF;

        RETURN NEW;

    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
        OR NEW.utente_id IS DISTINCT FROM OLD.utente_id
        OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
        OR NEW.importo_cents IS DISTINCT FROM OLD.importo_cents
        OR NEW.currency IS DISTINCT FROM OLD.currency
        OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
        RAISE EXCEPTION
            'WALLET_RECHARGE_IDENTITY_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.stripe_payment_intent IS NOT NULL
        AND NEW.stripe_payment_intent
            IS DISTINCT FROM OLD.stripe_payment_intent
    THEN
        RAISE EXCEPTION
            'WALLET_RECHARGE_INTENT_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.stato IN (
        'accreditata',
        'annullata',
        'rimborsata'
    ) THEN

        IF NEW IS DISTINCT FROM OLD THEN
            RAISE EXCEPTION
                'WALLET_RECHARGE_TERMINAL_STATE'
                USING ERRCODE = '55000';
        END IF;

        RETURN NEW;

    END IF;

    IF NEW.stato IS DISTINCT FROM OLD.stato
        AND NOT (

            (
                OLD.stato = 'in_creazione'
                AND NEW.stato IN (
                    'in_attesa',
                    'da_riconciliare',
                    'annullata'
                )
            )

            OR

            (
                OLD.stato = 'in_attesa'
                AND NEW.stato IN (
                    'accreditata',
                    'annullata',
                    'da_riconciliare',
                    'rimborsata'
                )
            )

            OR

            (
                OLD.stato = 'da_riconciliare'
                AND NEW.stato IN (
                    'in_attesa',
                    'accreditata',
                    'annullata',
                    'rimborsata'
                )
            )

        )
    THEN
        RAISE EXCEPTION
            'WALLET_RECHARGE_INVALID_TRANSITION'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.stato = 'accreditata' THEN

        IF NOT EXISTS (
            SELECT 1
            FROM public.transazioni_wallet w
            WHERE w.utente_id = NEW.utente_id
              AND w.tipo = 'RICARICA_WALLET'
              AND w.riferimento_id =
                    NEW.stripe_payment_intent
              AND w.importo * 100 =
                    NEW.importo_cents
        ) THEN
            RAISE EXCEPTION
                'WALLET_RECHARGE_CREDIT_NOT_FOUND'
                USING ERRCODE = '23514';
        END IF;

    END IF;

    NEW.updated_at = now();

    RETURN NEW;

END;
$$;

CREATE TRIGGER wallet_ricariche_guard_trg
BEFORE INSERT OR UPDATE OR DELETE
ON public.wallet_ricariche
FOR EACH ROW
EXECUTE FUNCTION public.wallet_ricariche_guard();

CREATE FUNCTION public.wallet_ricariche_truncate_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION
        'WALLET_RECHARGE_HISTORY_PROTECTED'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER wallet_ricariche_truncate_guard_trg
BEFORE TRUNCATE
ON public.wallet_ricariche
FOR EACH STATEMENT
EXECUTE FUNCTION
    public.wallet_ricariche_truncate_guard();

COMMIT;
