
BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE public.booking_idempotency (
    cliente_id integer NOT NULL
        REFERENCES public.utente(id) ON DELETE RESTRICT,

    idempotency_key uuid NOT NULL,

    request_hash text NOT NULL
        CHECK (request_hash ~ '^[0-9a-f]{64}$'),

    request_id uuid NOT NULL UNIQUE,

    payment_method text NOT NULL
        CHECK (payment_method IN ('wallet','stripe')),

    stato text NOT NULL DEFAULT 'in_elaborazione'
        CHECK (stato IN (
            'in_elaborazione',
            'completata',
            'da_riconciliare'
        )),

    pending_id integer,

    payment_intent_id text,

    importo_cents bigint
        CHECK (importo_cents > 0),

    created_at timestamptz NOT NULL DEFAULT NOW(),

    updated_at timestamptz NOT NULL DEFAULT NOW(),

    completed_at timestamptz,

    PRIMARY KEY (cliente_id, idempotency_key),

    CONSTRAINT booking_idempotency_completion_chk
        CHECK (
            (
                stato = 'completata'
                AND pending_id IS NOT NULL
                AND payment_intent_id IS NOT NULL
                AND importo_cents IS NOT NULL
                AND completed_at IS NOT NULL
            )
            OR
            (
                stato <> 'completata'
                AND completed_at IS NULL
            )
        )
);

CREATE UNIQUE INDEX booking_idempotency_pending_uidx
    ON public.booking_idempotency(pending_id)
    WHERE pending_id IS NOT NULL;

CREATE UNIQUE INDEX booking_idempotency_payment_uidx
    ON public.booking_idempotency(payment_intent_id)
    WHERE payment_intent_id IS NOT NULL;

CREATE FUNCTION public.booking_idempotency_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP IN ('DELETE','TRUNCATE') THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_HISTORY_PROTECTED'
            USING ERRCODE = '55000';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.stato <> 'in_elaborazione'
           OR NEW.pending_id IS NOT NULL
           OR NEW.payment_intent_id IS NOT NULL
           OR NEW.importo_cents IS NOT NULL
           OR NEW.completed_at IS NOT NULL
        THEN
            RAISE EXCEPTION
                'BOOKING_IDEMPOTENCY_INITIAL_STATE_INVALID'
                USING ERRCODE = '23514';
        END IF;

        RETURN NEW;
    END IF;

    IF NEW.cliente_id IS DISTINCT FROM OLD.cliente_id
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
       OR NEW.request_id IS DISTINCT FROM OLD.request_id
       OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_IDENTITY_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.stato = 'completata'
       AND NEW IS DISTINCT FROM OLD
    THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_COMPLETED_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.pending_id IS NOT NULL
       AND NEW.pending_id IS DISTINCT FROM OLD.pending_id
    THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_PENDING_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.payment_intent_id IS NOT NULL
       AND NEW.payment_intent_id IS DISTINCT FROM OLD.payment_intent_id
    THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_PAYMENT_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.importo_cents IS NOT NULL
       AND NEW.importo_cents IS DISTINCT FROM OLD.importo_cents
    THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_AMOUNT_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.stato = 'da_riconciliare'
       AND NEW.stato = 'in_elaborazione'
    THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_RECONCILIATION_REQUIRED'
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER booking_idempotency_guard_trg
BEFORE INSERT OR UPDATE OR DELETE
ON public.booking_idempotency
FOR EACH ROW
EXECUTE FUNCTION public.booking_idempotency_guard();

CREATE TRIGGER booking_idempotency_truncate_guard_trg
BEFORE TRUNCATE
ON public.booking_idempotency
FOR EACH STATEMENT
EXECUTE FUNCTION public.booking_idempotency_guard();

COMMIT;
