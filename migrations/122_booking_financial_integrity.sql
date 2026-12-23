
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.ar_gruppi,
           public.prenotazioni,
           public.pagamenti,
           public.ar_pagamenti
IN ACCESS EXCLUSIVE MODE NOWAIT;

CREATE FUNCTION public.booking_financial_identity_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_legacy boolean;
    v_unified boolean;
BEGIN

    IF TG_OP = 'UPDATE' THEN

        IF NEW.id IS NOT DISTINCT FROM OLD.id
           AND NEW.cliente_id
               IS NOT DISTINCT FROM OLD.cliente_id
           AND NEW.corsa_id
               IS NOT DISTINCT FROM OLD.corsa_id
           AND NEW.ar_group_id
               IS NOT DISTINCT FROM OLD.ar_group_id
           AND NEW.ar_tratta
               IS NOT DISTINCT FROM OLD.ar_tratta
        THEN
            RETURN NEW;
        END IF;

    END IF;

    IF current_setting('transaction_isolation')
       <> 'read committed'
    THEN
        RAISE EXCEPTION
            'BOOKING_FINANCIAL_ISOLATION_UNSUPPORTED'
            USING ERRCODE = '25000';
    END IF;

    -- Serializzazione con i pagamenti A/R.
    IF OLD.ar_group_id IS NOT NULL THEN

        PERFORM public.ar_exclusivity_lock_group(
            OLD.ar_group_id
        );

    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.pagamenti
        WHERE prenotazione_id = OLD.id
    )
    INTO v_legacy;

    SELECT EXISTS (
        SELECT 1
        FROM public.ar_pagamenti
        WHERE ar_group_id = OLD.ar_group_id
    )
    INTO v_unified;

    IF NOT v_legacy AND NOT v_unified THEN

        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;

        RETURN NEW;

    END IF;

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'BOOKING_FINANCIAL_HISTORY_PROTECTED'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id THEN
        RAISE EXCEPTION
            'BOOKING_FINANCIAL_ID_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.cliente_id IS DISTINCT FROM OLD.cliente_id THEN
        RAISE EXCEPTION
            'BOOKING_FINANCIAL_CUSTOMER_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.corsa_id IS DISTINCT FROM OLD.corsa_id THEN
        RAISE EXCEPTION
            'BOOKING_FINANCIAL_RIDE_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.ar_group_id IS DISTINCT FROM OLD.ar_group_id THEN
        RAISE EXCEPTION
            'BOOKING_FINANCIAL_GROUP_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    IF NEW.ar_tratta IS DISTINCT FROM OLD.ar_tratta THEN
        RAISE EXCEPTION
            'BOOKING_FINANCIAL_LEG_IMMUTABLE'
            USING ERRCODE = '55000';
    END IF;

    RETURN NEW;

END;
$$;

CREATE TRIGGER booking_financial_identity_guard_trg
BEFORE UPDATE OF
    id,
    cliente_id,
    corsa_id,
    ar_group_id,
    ar_tratta
OR DELETE
ON public.prenotazioni
FOR EACH ROW
EXECUTE FUNCTION public.booking_financial_identity_guard();


-- Protezione contro TRUNCATE, che non esegue
-- i trigger DELETE per singola riga.

CREATE FUNCTION public.booking_financial_truncate_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

    RAISE EXCEPTION
        'BOOKING_FINANCIAL_TRUNCATE_FORBIDDEN'
        USING ERRCODE = '55000';

END;
$$;

CREATE TRIGGER booking_financial_truncate_guard_trg
BEFORE TRUNCATE
ON public.prenotazioni
FOR EACH STATEMENT
EXECUTE FUNCTION public.booking_financial_truncate_guard();

COMMIT;
