
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.pending,
           public.pagamenti,
           public.transazioni_wallet
IN ACCESS EXCLUSIVE MODE NOWAIT;

-- Preflight: nessun pagamento associato
-- a un rimborso gia registrato.

DO $$
BEGIN

  IF EXISTS (
    SELECT 1
    FROM public.pagamenti p
    JOIN public.transazioni_wallet w
      ON p.stripe_payment_intent =
         'wallet_' || w.riferimento_id
    WHERE w.tipo = 'RIMBORSO_CORSA'
  ) THEN

    RAISE EXCEPTION
      'WALLET_EXISTING_PAYMENT_REFUND_CONFLICT'
      USING ERRCODE = '23514';

  END IF;

END;
$$;


CREATE FUNCTION public.wallet_payment_state_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_pending public.pending%ROWTYPE;
BEGIN

  IF NEW.stripe_payment_intent IS NULL
     OR left(NEW.stripe_payment_intent,7)
        <> 'wallet_' THEN

    RETURN NEW;

  END IF;

  IF current_setting('transaction_isolation')
       <> 'read committed' THEN

    RAISE EXCEPTION
      'WALLET_PAYMENT_ISOLATION_UNSUPPORTED'
      USING ERRCODE = '25000';

  END IF;

  SELECT *
  INTO v_pending
  FROM public.pending
  WHERE payment_intent_id =
        NEW.stripe_payment_intent
  FOR UPDATE NOWAIT;

  IF NOT FOUND THEN

    RAISE EXCEPTION
      'WALLET_PAYMENT_PENDING_NOT_FOUND'
      USING ERRCODE = '23514';

  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.transazioni_wallet
    WHERE tipo = 'RIMBORSO_CORSA'
      AND riferimento_id =
          v_pending.request_id::text
  ) THEN

    RAISE EXCEPTION
      'WALLET_PAYMENT_ALREADY_REFUNDED'
      USING ERRCODE = '23514';

  END IF;

  IF v_pending.stato IS DISTINCT FROM
       'accettata' THEN

    RAISE EXCEPTION
      'WALLET_PAYMENT_PENDING_STATE_CONFLICT'
      USING ERRCODE = '23514';

  END IF;

  IF v_pending.tipo_corsa
       IS DISTINCT FROM 'privata'
     OR v_pending.ar_group_id IS NOT NULL
     OR v_pending.ar_tratta IS NOT NULL
     OR v_pending.ar_vincolata IS TRUE THEN

    RAISE EXCEPTION
      'WALLET_PAYMENT_SERVICE_UNSUPPORTED'
      USING ERRCODE = '23514';

  END IF;

  RETURN NEW;

END;
$$;


CREATE TRIGGER wallet_payment_state_guard_trg
BEFORE INSERT OR UPDATE OF stripe_payment_intent
ON public.pagamenti
FOR EACH ROW
EXECUTE FUNCTION public.wallet_payment_state_guard();

COMMIT;
