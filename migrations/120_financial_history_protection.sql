BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.pagamenti
IN ACCESS EXCLUSIVE MODE NOWAIT;

CREATE OR REPLACE FUNCTION
public.legacy_payment_removal_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION
        'LEGACY_PAYMENT_HISTORY_PROTECTED'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER legacy_payment_delete_guard_trg
BEFORE DELETE ON public.pagamenti
FOR EACH ROW
EXECUTE FUNCTION
public.legacy_payment_removal_guard();

CREATE TRIGGER legacy_payment_truncate_guard_trg
BEFORE TRUNCATE ON public.pagamenti
FOR EACH STATEMENT
EXECUTE FUNCTION
public.legacy_payment_removal_guard();

COMMIT;