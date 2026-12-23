
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.pending,
           public.transazioni_wallet,
           public.pagamenti
IN ACCESS EXCLUSIVE MODE NOWAIT;

-- Verifica rimborsi esistenti.

DO $$
BEGIN

  IF EXISTS (
    SELECT 1
    FROM public.transazioni_wallet w
    WHERE w.tipo = 'RIMBORSO_CORSA'
      AND NOT EXISTS (
        SELECT 1
        FROM public.pending p
        WHERE p.request_id::text = w.riferimento_id
          AND p.payment_intent_id =
              'wallet_' || w.riferimento_id
          AND p.cliente_id = w.utente_id
          AND p.stato = 'rifiutata'
          AND p.corsa_id IS NULL
          AND p.tipo_corsa = 'privata'
          AND p.ar_group_id IS NULL
          AND p.ar_vincolata IS NOT TRUE
      )
  ) THEN

    RAISE EXCEPTION
      'WALLET_EXISTING_REFUND_REQUIRES_REVIEW'
      USING ERRCODE = '23514';

  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.transazioni_wallet w
    JOIN public.pagamenti p
      ON p.stripe_payment_intent =
         'wallet_' || w.riferimento_id
    WHERE w.tipo = 'RIMBORSO_CORSA'
  ) THEN

    RAISE EXCEPTION
      'WALLET_EXISTING_REFUND_PAYMENT_CONFLICT'
      USING ERRCODE = '23514';

  END IF;

END;
$$;


CREATE FUNCTION public.wallet_refund_state_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_pending public.pending%ROWTYPE;
BEGIN

  IF NEW.tipo IS DISTINCT FROM 'RIMBORSO_CORSA' THEN
    RETURN NEW;
  END IF;

  IF current_setting('transaction_isolation')
       <> 'read committed' THEN

    RAISE EXCEPTION
      'WALLET_REFUND_ISOLATION_UNSUPPORTED'
      USING ERRCODE = '25000';

  END IF;

  SELECT *
  INTO v_pending
  FROM public.pending
  WHERE payment_intent_id =
        'wallet_' || NEW.riferimento_id
    AND request_id::text = NEW.riferimento_id
  FOR UPDATE NOWAIT;

  IF NOT FOUND THEN

    RAISE EXCEPTION
      'WALLET_REFUND_PENDING_NOT_FOUND'
      USING ERRCODE = '23514';

  END IF;

  IF v_pending.cliente_id
       IS DISTINCT FROM NEW.utente_id THEN

    RAISE EXCEPTION
      'WALLET_REFUND_PENDING_OWNER_CONFLICT'
      USING ERRCODE = '23514';

  END IF;

  IF v_pending.tipo_corsa
       IS DISTINCT FROM 'privata'
     OR v_pending.ar_group_id IS NOT NULL
     OR v_pending.ar_tratta IS NOT NULL
     OR v_pending.ar_vincolata IS TRUE THEN

    RAISE EXCEPTION
      'WALLET_REFUND_SERVICE_UNSUPPORTED'
      USING ERRCODE = '23514';

  END IF;

  IF v_pending.stato IS DISTINCT FROM 'pending'
     OR v_pending.corsa_id IS NOT NULL THEN

    RAISE EXCEPTION
      'WALLET_REFUND_OPERATIONAL_STATE_CONFLICT'
      USING ERRCODE = '23514';

  END IF;

  IF v_pending.prezzo
       IS DISTINCT FROM NEW.importo THEN

    RAISE EXCEPTION
      'WALLET_REFUND_PENDING_AMOUNT_CONFLICT'
      USING ERRCODE = '23514';

  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.pagamenti
    WHERE stripe_payment_intent =
          v_pending.payment_intent_id
  ) THEN

    RAISE EXCEPTION
      'WALLET_REFUND_PAYMENT_ALREADY_EXISTS'
      USING ERRCODE = '23514';

  END IF;

  RETURN NEW;

END;
$$;


CREATE TRIGGER wallet_refund_state_guard_trg
BEFORE INSERT
ON public.transazioni_wallet
FOR EACH ROW
EXECUTE FUNCTION public.wallet_refund_state_guard();


-- Verifica coerenza finale della transazione.
-- Il rimborso e il rifiuto della richiesta
-- devono essere confermati insieme.

CREATE FUNCTION public.wallet_refund_final_state_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

  IF NEW.tipo IS DISTINCT FROM 'RIMBORSO_CORSA' THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.pending p
    WHERE p.payment_intent_id =
          'wallet_' || NEW.riferimento_id
      AND p.request_id::text = NEW.riferimento_id
      AND p.cliente_id = NEW.utente_id
      AND p.stato = 'rifiutata'
      AND p.corsa_id IS NULL
      AND p.prezzo = NEW.importo
  ) THEN

    RAISE EXCEPTION
      'WALLET_REFUND_FINAL_STATE_CONFLICT'
      USING ERRCODE = '23514';

  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.pagamenti
    WHERE stripe_payment_intent =
          'wallet_' || NEW.riferimento_id
  ) THEN

    RAISE EXCEPTION
      'WALLET_REFUND_FINAL_PAYMENT_CONFLICT'
      USING ERRCODE = '23514';

  END IF;

  RETURN NULL;

END;
$$;


CREATE CONSTRAINT TRIGGER wallet_refund_final_state_guard_trg
AFTER INSERT
ON public.transazioni_wallet
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION public.wallet_refund_final_state_guard();

COMMIT;
