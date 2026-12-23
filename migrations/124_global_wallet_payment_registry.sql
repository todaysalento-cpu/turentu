
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE
  public.pagamenti,
  public.ar_pagamenti,
  public.transazioni_wallet,
  public.stripe_payment_intent_registry
IN ACCESS EXCLUSIVE MODE NOWAIT;

-- GLOBAL WALLET PAYMENT REGISTRY V3

CREATE FUNCTION public.global_pi_wallet_reference_valid(
  p_intent text,
  p_user_id bigint
)
RETURNS boolean
LANGUAGE plpgsql
AS $$
BEGIN

  IF p_intent IS NULL THEN
    RETURN false;
  END IF;

  IF p_intent ~ '^pi_[A-Za-z0-9_]+$' THEN
    RETURN true;
  END IF;

  RETURN COALESCE(
    current_database() = 'turentu_wallet_concurrency_test'
    AND host(inet_server_addr()) = '127.0.0.1'
    AND p_intent ~
      '^pi_test_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND EXISTS (
      SELECT 1
      FROM public.utente
      WHERE id = p_user_id
        AND ambiente_operativo = 'test'
    ),
    false
  );

END;
$$;

-- PREFLIGHT

DO $$
BEGIN

  IF EXISTS (
    SELECT 1
    FROM public.transazioni_wallet t
    JOIN public.stripe_payment_intent_registry r
      ON r.payment_intent_id = t.riferimento_id
    WHERE t.tipo = 'RICARICA_WALLET'
  ) THEN

    RAISE EXCEPTION
      'GLOBAL_PI_EXISTING_WALLET_COLLISION'
      USING ERRCODE = '23505';

  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.transazioni_wallet t
    WHERE t.tipo = 'RICARICA_WALLET'
      AND left(t.riferimento_id,3) = 'pi_'
      AND NOT public.global_pi_wallet_reference_valid(
        t.riferimento_id,t.utente_id
      )
  ) THEN

    RAISE EXCEPTION
      'GLOBAL_PI_INVALID_WALLET_REFERENCE'
      USING ERRCODE = '23514';

  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.transazioni_wallet t
    WHERE t.tipo = 'RICARICA_WALLET'
      AND public.global_pi_wallet_reference_valid(
        t.riferimento_id,t.utente_id
      )
      AND (
        t.importo IS NULL
        OR t.importo <= 0
        OR t.importo::text IN (
          'NaN','Infinity','-Infinity'
        )
      )
  ) THEN

    RAISE EXCEPTION
      'GLOBAL_PI_INVALID_WALLET_AMOUNT'
      USING ERRCODE = '23514';

  END IF;

END;
$$;

-- ESTENSIONE VINCOLI REGISTRO

ALTER TABLE public.stripe_payment_intent_registry
DROP CONSTRAINT
  stripe_payment_intent_registry_owner_type_check;

ALTER TABLE public.stripe_payment_intent_registry
ADD CONSTRAINT
  stripe_payment_intent_registry_owner_type_check
CHECK (
  owner_type IN ('legacy','ar','wallet')
);

ALTER TABLE public.stripe_payment_intent_registry
DROP CONSTRAINT
  stripe_payment_intent_registry_payment_intent_id_check;

ALTER TABLE public.stripe_payment_intent_registry
ADD CONSTRAINT
  stripe_payment_intent_registry_payment_intent_id_check
CHECK (
  payment_intent_id ~ '^pi_[A-Za-z0-9_]+$'
  OR (
    owner_type = 'wallet'
    AND payment_intent_id ~
      '^pi_test_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  )
);

-- CONTROLLO PROPRIETARIO

CREATE OR REPLACE FUNCTION
  public.global_pi_registry_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

  IF NEW.owner_type = 'legacy' THEN

    IF NOT EXISTS (
      SELECT 1
      FROM public.pagamenti
      WHERE id::text = NEW.owner_id
        AND stripe_payment_intent =
          NEW.payment_intent_id
    ) THEN

      RAISE EXCEPTION
        'GLOBAL_PI_LEGACY_OWNER_NOT_FOUND'
        USING ERRCODE = '23514';

    END IF;

  ELSIF NEW.owner_type = 'ar' THEN

    IF NOT EXISTS (
      SELECT 1
      FROM public.ar_pagamenti
      WHERE id::text = NEW.owner_id
        AND stripe_payment_intent =
          NEW.payment_intent_id
    ) THEN

      RAISE EXCEPTION
        'GLOBAL_PI_AR_OWNER_NOT_FOUND'
        USING ERRCODE = '23514';

    END IF;

  ELSIF NEW.owner_type = 'wallet' THEN

    IF NOT EXISTS (
      SELECT 1
      FROM public.transazioni_wallet t
      WHERE t.id::text = NEW.owner_id
        AND t.riferimento_id =
          NEW.payment_intent_id
        AND t.tipo = 'RICARICA_WALLET'
        AND public.global_pi_wallet_reference_valid(
          t.riferimento_id,t.utente_id
        )
        AND t.importo > 0
        AND t.importo::text NOT IN (
          'NaN','Infinity','-Infinity'
        )
    ) THEN

      RAISE EXCEPTION
        'GLOBAL_PI_WALLET_OWNER_NOT_FOUND'
        USING ERRCODE = '23514';

    END IF;

  ELSE

    RAISE EXCEPTION
      'GLOBAL_PI_UNKNOWN_OWNER_TYPE'
      USING ERRCODE = '23514';

  END IF;

  RETURN NEW;

END;
$$;

-- REGISTRAZIONE GLOBALE

CREATE OR REPLACE FUNCTION public.global_pi_register(
  p_intent text,
  p_owner_type text,
  p_owner_id text
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_owner_type text;
  v_owner_id text;
BEGIN

  IF p_intent IS NULL THEN
    RETURN;
  END IF;

  IF p_owner_type = 'legacy'
     AND left(p_intent,7) = 'wallet_' THEN
    RETURN;
  END IF;

  IF p_intent !~ '^pi_[A-Za-z0-9_]+$' THEN

    IF NOT COALESCE(
      p_owner_type = 'wallet'
      AND EXISTS (
        SELECT 1
        FROM public.transazioni_wallet t
        WHERE t.id::text = p_owner_id
          AND t.riferimento_id = p_intent
          AND t.tipo = 'RICARICA_WALLET'
          AND public.global_pi_wallet_reference_valid(
            t.riferimento_id,t.utente_id
          )
      ),
      false
    ) THEN

      RAISE EXCEPTION
        'GLOBAL_PI_INVALID_REFERENCE'
        USING ERRCODE = '23514';

    END IF;

  END IF;

  IF current_setting('transaction_isolation')
     <> 'read committed' THEN

    RAISE EXCEPTION
      'GLOBAL_PI_ISOLATION_UNSUPPORTED'
      USING ERRCODE = '25000';

  END IF;

  INSERT INTO public.stripe_payment_intent_registry (
    payment_intent_id,
    owner_type,
    owner_id
  )
  VALUES (
    p_intent,
    p_owner_type,
    p_owner_id
  )
  ON CONFLICT (payment_intent_id) DO NOTHING;

  SELECT owner_type,owner_id
  INTO v_owner_type,v_owner_id
  FROM public.stripe_payment_intent_registry
  WHERE payment_intent_id = p_intent;

  IF NOT FOUND THEN

    RAISE EXCEPTION
      'GLOBAL_PI_REGISTRATION_NOT_FOUND'
      USING ERRCODE = '55000';

  END IF;

  IF v_owner_type IS DISTINCT FROM p_owner_type
     OR v_owner_id IS DISTINCT FROM p_owner_id THEN

    RAISE EXCEPTION
      'GLOBAL_PI_OWNER_CONFLICT'
      USING ERRCODE = '23505';

  END IF;

END;
$$;

-- BACKFILL RICARICHE ESISTENTI

INSERT INTO public.stripe_payment_intent_registry (
  payment_intent_id,
  owner_type,
  owner_id
)
SELECT
  t.riferimento_id,
  'wallet',
  t.id::text
FROM public.transazioni_wallet t
WHERE t.tipo = 'RICARICA_WALLET'
  AND public.global_pi_wallet_reference_valid(
    t.riferimento_id,t.utente_id
  );

-- REGISTRAZIONE AUTOMATICA

CREATE FUNCTION public.global_pi_wallet_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

  IF NEW.tipo IS DISTINCT FROM 'RICARICA_WALLET' THEN
    RETURN NULL;
  END IF;

  IF NEW.riferimento_id IS NULL THEN
    RETURN NULL;
  END IF;

  IF left(NEW.riferimento_id,3) <> 'pi_' THEN
    RETURN NULL;
  END IF;

  IF NOT public.global_pi_wallet_reference_valid(
    NEW.riferimento_id,NEW.utente_id
  ) THEN

    RAISE EXCEPTION
      'GLOBAL_PI_INVALID_WALLET_REFERENCE'
      USING ERRCODE = '23514';

  END IF;

  IF NEW.importo IS NULL
     OR NEW.importo <= 0
     OR NEW.importo::text IN (
       'NaN','Infinity','-Infinity'
     ) THEN

    RAISE EXCEPTION
      'GLOBAL_PI_INVALID_WALLET_AMOUNT'
      USING ERRCODE = '23514';

  END IF;

  PERFORM public.global_pi_register(
    NEW.riferimento_id,
    'wallet',
    NEW.id::text
  );

  RETURN NULL;

END;
$$;

CREATE TRIGGER global_pi_wallet_guard_trg
AFTER INSERT
ON public.transazioni_wallet
FOR EACH ROW
EXECUTE FUNCTION public.global_pi_wallet_guard();

COMMIT;
