
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.pagamenti,
           public.prenotazioni
IN ACCESS EXCLUSIVE MODE NOWAIT;

-- Controllo preliminare dei dati esistenti.

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.pagamenti p
        LEFT JOIN public.prenotazioni pr
          ON pr.id = p.prenotazione_id
        WHERE p.prenotazione_id IS NOT NULL
          AND p.corsa_id IS NOT NULL
          AND p.corsa_id IS DISTINCT FROM pr.corsa_id
    ) THEN
        RAISE EXCEPTION
            'LEGACY_PAYMENT_EXISTING_RIDE_CONFLICT'
            USING ERRCODE = '23514';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION
public.legacy_payment_identity_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    booking_ride_id integer;
BEGIN

    IF TG_OP = 'UPDATE' THEN

        IF NEW.id IS DISTINCT FROM OLD.id THEN
            RAISE EXCEPTION
                'LEGACY_PAYMENT_ID_IMMUTABLE'
                USING ERRCODE = '55000';
        END IF;

        IF OLD.prenotazione_id IS NOT NULL
           AND NEW.prenotazione_id
               IS DISTINCT FROM OLD.prenotazione_id
        THEN
            RAISE EXCEPTION
                'LEGACY_PAYMENT_BOOKING_IMMUTABLE'
                USING ERRCODE = '55000';
        END IF;

        IF OLD.corsa_id IS NOT NULL
           AND NEW.corsa_id
               IS DISTINCT FROM OLD.corsa_id
        THEN
            RAISE EXCEPTION
                'LEGACY_PAYMENT_RIDE_IMMUTABLE'
                USING ERRCODE = '55000';
        END IF;

        IF OLD.stripe_payment_intent IS NOT NULL
           AND NEW.stripe_payment_intent
               IS DISTINCT FROM OLD.stripe_payment_intent
        THEN
            RAISE EXCEPTION
                'LEGACY_PAYMENT_INTENT_IMMUTABLE'
                USING ERRCODE = '55000';
        END IF;

        IF OLD.currency IS NOT NULL
           AND NEW.currency IS DISTINCT FROM OLD.currency
        THEN
            RAISE EXCEPTION
                'LEGACY_PAYMENT_CURRENCY_IMMUTABLE'
                USING ERRCODE = '55000';
        END IF;

    END IF;

    IF NEW.currency IS NOT NULL
       AND NEW.currency <> 'eur'
    THEN
        RAISE EXCEPTION
            'LEGACY_PAYMENT_INVALID_CURRENCY'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.stripe_payment_intent IS NOT NULL
       AND btrim(NEW.stripe_payment_intent) = ''
    THEN
        RAISE EXCEPTION
            'LEGACY_PAYMENT_EMPTY_INTENT'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.prenotazione_id IS NOT NULL THEN

        SELECT pr.corsa_id
        INTO booking_ride_id
        FROM public.prenotazioni pr
        WHERE pr.id = NEW.prenotazione_id
        FOR UPDATE NOWAIT;

        IF NOT FOUND THEN
            RAISE EXCEPTION
                'LEGACY_PAYMENT_BOOKING_NOT_FOUND'
                USING ERRCODE = '23503';
        END IF;

        IF NEW.corsa_id IS NOT NULL
           AND NEW.corsa_id
               IS DISTINCT FROM booking_ride_id
        THEN
            RAISE EXCEPTION
                'LEGACY_PAYMENT_RIDE_CONFLICT'
                USING ERRCODE = '23514';
        END IF;

    END IF;

    RETURN NEW;

END;
$$;

CREATE TRIGGER legacy_payment_identity_guard_trg
BEFORE INSERT OR UPDATE OF
    id,
    prenotazione_id,
    corsa_id,
    stripe_payment_intent,
    currency
ON public.pagamenti
FOR EACH ROW
EXECUTE FUNCTION
public.legacy_payment_identity_guard();

COMMIT;
