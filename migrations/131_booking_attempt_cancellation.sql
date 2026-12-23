
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.booking_idempotency
IN ACCESS EXCLUSIVE MODE NOWAIT;

CREATE TABLE public.booking_attempt_cancellations (

    cliente_id integer NOT NULL
        REFERENCES public.utente(id)
        ON DELETE RESTRICT,

    idempotency_key uuid NOT NULL,

    motivo text NOT NULL
        DEFAULT 'annullamento_cliente'
        CHECK (motivo = 'annullamento_cliente'),

    created_at timestamptz NOT NULL
        DEFAULT NOW(),

    PRIMARY KEY (
        cliente_id,
        idempotency_key
    )
);

CREATE FUNCTION public.booking_attempt_cancellation_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION
            'BOOKING_CANCELLATION_HISTORY_PROTECTED'
            USING ERRCODE = '55000';
    END IF;

    IF current_setting('transaction_isolation')
       <> 'read committed'
    THEN
        RAISE EXCEPTION
            'BOOKING_CANCELLATION_ISOLATION_UNSUPPORTED'
            USING ERRCODE = '25000';
    END IF;

    PERFORM id
    FROM public.utente
    WHERE id = NEW.cliente_id
    FOR UPDATE NOWAIT;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'BOOKING_CANCELLATION_CUSTOMER_NOT_FOUND'
            USING ERRCODE = '23503';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.booking_idempotency
        WHERE cliente_id = NEW.cliente_id
          AND idempotency_key = NEW.idempotency_key
    ) THEN
        RAISE EXCEPTION
            'BOOKING_CANCELLATION_REGISTERED_PAYMENT'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;

END;
$$;

CREATE TRIGGER booking_attempt_cancellation_guard_trg
BEFORE INSERT OR UPDATE OR DELETE
ON public.booking_attempt_cancellations
FOR EACH ROW
EXECUTE FUNCTION
    public.booking_attempt_cancellation_guard();

CREATE TRIGGER booking_attempt_cancellation_truncate_trg
BEFORE TRUNCATE
ON public.booking_attempt_cancellations
FOR EACH STATEMENT
EXECUTE FUNCTION
    public.booking_attempt_cancellation_guard();


CREATE FUNCTION public.booking_cancelled_key_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

    IF current_setting('transaction_isolation')
       <> 'read committed'
    THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_ISOLATION_UNSUPPORTED'
            USING ERRCODE = '25000';
    END IF;

    PERFORM id
    FROM public.utente
    WHERE id = NEW.cliente_id
    FOR UPDATE NOWAIT;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'BOOKING_CUSTOMER_NOT_FOUND'
            USING ERRCODE = '23503';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.booking_attempt_cancellations
        WHERE cliente_id = NEW.cliente_id
          AND idempotency_key = NEW.idempotency_key
    ) THEN
        RAISE EXCEPTION
            'BOOKING_IDEMPOTENCY_CANCELLED'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;

END;
$$;

CREATE TRIGGER booking_cancelled_key_guard_trg
BEFORE INSERT
ON public.booking_idempotency
FOR EACH ROW
EXECUTE FUNCTION public.booking_cancelled_key_guard();

COMMIT;
