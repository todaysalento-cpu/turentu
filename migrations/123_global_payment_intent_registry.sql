
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE
  public.pagamenti,
  public.ar_pagamenti
IN ACCESS EXCLUSIVE MODE NOWAIT;

-- PREFLIGHT: riferimenti A/R non validi.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.ar_pagamenti
    WHERE stripe_payment_intent IS NOT NULL
      AND stripe_payment_intent !~ '^pi_[A-Za-z0-9_]+$'
  ) THEN
    RAISE EXCEPTION
      'GLOBAL_PI_INVALID_AR_REFERENCE'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.pagamenti
    WHERE stripe_payment_intent IS NOT NULL
      AND stripe_payment_intent NOT LIKE 'wallet\_%' ESCAPE '\'
      AND stripe_payment_intent !~ '^pi_[A-Za-z0-9_]+$'
  ) THEN
    RAISE EXCEPTION
      'GLOBAL_PI_INVALID_LEGACY_REFERENCE'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.pagamenti p
    JOIN public.ar_pagamenti a
      ON a.stripe_payment_intent =
         p.stripe_payment_intent
    WHERE p.stripe_payment_intent IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'GLOBAL_PI_EXISTING_COLLISION'
      USING ERRCODE = '23505';
  END IF;
END;
$$;

-- REGISTRO CENTRALE.

CREATE TABLE public.stripe_payment_intent_registry (
  payment_intent_id text PRIMARY KEY,

  owner_type text NOT NULL
    CHECK (owner_type IN ('legacy','ar')),

  owner_id text NOT NULL
    CHECK (length(trim(owner_id)) > 0),

  created_at timestamptz NOT NULL DEFAULT now(),

  CHECK (
    payment_intent_id ~ '^pi_[A-Za-z0-9_]+$'
  ),

  UNIQUE (owner_type, owner_id)
);

-- BACKFILL LEGACY.

INSERT INTO public.stripe_payment_intent_registry (
  payment_intent_id,
  owner_type,
  owner_id
)
SELECT
  stripe_payment_intent,
  'legacy',
  id::text
FROM public.pagamenti
WHERE stripe_payment_intent ~ '^pi_[A-Za-z0-9_]+$';

-- BACKFILL A/R.

INSERT INTO public.stripe_payment_intent_registry (
  payment_intent_id,
  owner_type,
  owner_id
)
SELECT
  stripe_payment_intent,
  'ar',
  id::text
FROM public.ar_pagamenti
WHERE stripe_payment_intent IS NOT NULL;

-- REGISTRAZIONE ATOMICA.

CREATE FUNCTION public.global_pi_register(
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
    RAISE EXCEPTION
      'GLOBAL_PI_INVALID_REFERENCE'
      USING ERRCODE = '23514';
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

  SELECT owner_type, owner_id
  INTO v_owner_type, v_owner_id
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

-- TRIGGER LEGACY.

CREATE FUNCTION public.global_pi_legacy_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

  PERFORM public.global_pi_register(
    NEW.stripe_payment_intent,
    'legacy',
    NEW.id::text
  );

  RETURN NULL;

END;
$$;

CREATE TRIGGER global_pi_legacy_guard_trg
AFTER INSERT OR UPDATE OF stripe_payment_intent
ON public.pagamenti
FOR EACH ROW
EXECUTE FUNCTION public.global_pi_legacy_guard();

-- TRIGGER A/R.

CREATE FUNCTION public.global_pi_ar_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

  PERFORM public.global_pi_register(
    NEW.stripe_payment_intent,
    'ar',
    NEW.id::text
  );

  RETURN NULL;

END;
$$;

CREATE TRIGGER global_pi_ar_guard_trg
AFTER INSERT OR UPDATE OF stripe_payment_intent
ON public.ar_pagamenti
FOR EACH ROW
EXECUTE FUNCTION public.global_pi_ar_guard();

-- PROTEZIONE STORICO REGISTRO.

CREATE FUNCTION public.global_pi_registry_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN

  RAISE EXCEPTION
    'GLOBAL_PI_REGISTRY_IMMUTABLE'
    USING ERRCODE = '55000';

END;
$$;

CREATE TRIGGER global_pi_registry_immutable_trg
BEFORE UPDATE OR DELETE
ON public.stripe_payment_intent_registry
FOR EACH ROW
EXECUTE FUNCTION public.global_pi_registry_immutable();

CREATE TRIGGER global_pi_registry_truncate_trg
BEFORE TRUNCATE
ON public.stripe_payment_intent_registry
FOR EACH STATEMENT
EXECUTE FUNCTION public.global_pi_registry_immutable();

-- VERIFICA TITOLARE EFFETTIVO.

CREATE FUNCTION public.global_pi_registry_owner_guard()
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

  END IF;

  RETURN NEW;

END;
$$;

CREATE TRIGGER global_pi_registry_owner_guard_trg
BEFORE INSERT
ON public.stripe_payment_intent_registry
FOR EACH ROW
EXECUTE FUNCTION public.global_pi_registry_owner_guard();

COMMIT;
