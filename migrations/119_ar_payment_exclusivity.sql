
BEGIN;

LOCK TABLE public.ar_gruppi,
           public.prenotazioni,
           public.pagamenti,
           public.ar_pagamenti
IN ACCESS EXCLUSIVE MODE NOWAIT;

-- Preflight: nessuna sovrapposizione preesistente.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.ar_pagamenti ap
    JOIN public.prenotazioni pr
      ON pr.ar_group_id = ap.ar_group_id
    JOIN public.pagamenti p
      ON p.prenotazione_id = pr.id
  ) THEN
    RAISE EXCEPTION 'AR_EXISTING_PAYMENT_CONFLICT';
  END IF;
END;
$$;

-- Serializzazione comune per gruppo A/R.
CREATE FUNCTION public.ar_exclusivity_lock_group(
  p_group uuid
)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_group IS NULL THEN
    RETURN;
  END IF;

  IF current_setting('transaction_isolation')
       <> 'read committed' THEN
    RAISE EXCEPTION 'AR_EXCLUSIVITY_ISOLATION_UNSUPPORTED'
      USING ERRCODE = '25000';
  END IF;

  PERFORM id
  FROM public.ar_gruppi
  WHERE id = p_group
  FOR UPDATE NOWAIT;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'AR_EXCLUSIVITY_GROUP_NOT_FOUND';
  END IF;
END;
$$;

-- Protezione dei pagamenti legacy.
CREATE FUNCTION public.ar_legacy_payment_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_group uuid;
BEGIN
  IF NEW.prenotazione_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT ar_group_id
  INTO v_group
  FROM public.prenotazioni
  WHERE id = NEW.prenotazione_id
  FOR UPDATE NOWAIT;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'AR_EXCLUSIVITY_BOOKING_NOT_FOUND';
  END IF;

  IF v_group IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM public.ar_exclusivity_lock_group(v_group);

  IF EXISTS (
    SELECT 1
    FROM public.ar_pagamenti
    WHERE ar_group_id = v_group
  ) THEN
    RAISE EXCEPTION 'AR_LEGACY_PAYMENT_FORBIDDEN'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER ar_legacy_payment_guard_trg
BEFORE INSERT OR UPDATE OF prenotazione_id
ON public.pagamenti
FOR EACH ROW
EXECUTE FUNCTION public.ar_legacy_payment_guard();

-- Protezione inversa del pagamento unificato.
CREATE FUNCTION public.ar_unified_exclusivity_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM public.ar_exclusivity_lock_group(
    NEW.ar_group_id
  );

  IF EXISTS (
    SELECT 1
    FROM public.prenotazioni pr
    JOIN public.pagamenti p
      ON p.prenotazione_id = pr.id
    WHERE pr.ar_group_id = NEW.ar_group_id
  ) THEN
    RAISE EXCEPTION 'AR_EXISTING_LEGACY_PAYMENT'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER ar_unified_exclusivity_guard_trg
BEFORE INSERT
ON public.ar_pagamenti
FOR EACH ROW
EXECUTE FUNCTION public.ar_unified_exclusivity_guard();

-- Protezione delle associazioni delle prenotazioni.
CREATE FUNCTION public.ar_booking_exclusivity_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_group uuid;
  v_old_group uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_old_group := OLD.ar_group_id;
  END IF;

  IF NEW.ar_group_id IS NULL
     AND v_old_group IS NULL THEN
    RETURN NEW;
  END IF;

  -- Ordine deterministico dei gruppi.
  FOR v_group IN
    SELECT DISTINCT x
    FROM unnest(
      ARRAY[v_old_group, NEW.ar_group_id]
    ) AS t(x)
    WHERE x IS NOT NULL
    ORDER BY x
  LOOP
    PERFORM public.ar_exclusivity_lock_group(v_group);
  END LOOP;

  -- Impedisce lo scollegamento di una prenotazione
  -- già appartenente a un pagamento unificato.
  IF TG_OP = 'UPDATE' THEN
    IF OLD.ar_group_id IS DISTINCT FROM NEW.ar_group_id
       AND EXISTS (
         SELECT 1
         FROM public.ar_pagamenti
         WHERE ar_group_id = OLD.ar_group_id
       ) THEN
      RAISE EXCEPTION 'AR_UNIFIED_BOOKING_REASSIGNMENT_FORBIDDEN'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.ar_group_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.ar_pagamenti
       WHERE ar_group_id = NEW.ar_group_id
     )
     AND EXISTS (
       SELECT 1
       FROM public.pagamenti
       WHERE prenotazione_id = NEW.id
     ) THEN
    RAISE EXCEPTION 'AR_BOOKING_LEGACY_CONFLICT'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER ar_booking_exclusivity_guard_trg
BEFORE INSERT OR UPDATE OF ar_group_id
ON public.prenotazioni
FOR EACH ROW
EXECUTE FUNCTION public.ar_booking_exclusivity_guard();

COMMIT;
