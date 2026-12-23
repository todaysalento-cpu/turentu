
BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.pending
IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $$
BEGIN

  IF EXISTS (
    SELECT 1
    FROM public.pending
    WHERE left(payment_intent_id,7) = 'wallet_'
    GROUP BY request_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'WALLET_PENDING_DUPLICATE_REQUEST'
      USING ERRCODE = '23505';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.pending
    WHERE left(payment_intent_id,7) = 'wallet_'
    GROUP BY payment_intent_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'WALLET_PENDING_DUPLICATE_REFERENCE'
      USING ERRCODE = '23505';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.pending
    WHERE left(payment_intent_id,7) = 'wallet_'
      AND (
        request_id IS NULL
        OR payment_intent_id IS DISTINCT FROM
           ('wallet_' || request_id::text)
      )
  ) THEN
    RAISE EXCEPTION
      'WALLET_PENDING_INVALID_EXISTING_REFERENCE'
      USING ERRCODE = '23514';
  END IF;

END;
$$;

CREATE UNIQUE INDEX wallet_pending_request_unique_idx
ON public.pending (request_id)
WHERE left(payment_intent_id,7) = 'wallet_';

CREATE UNIQUE INDEX wallet_pending_reference_unique_idx
ON public.pending (payment_intent_id)
WHERE left(payment_intent_id,7) = 'wallet_';

ALTER TABLE public.pending
ADD CONSTRAINT wallet_pending_reference_integrity_chk
CHECK (
  CASE
    WHEN left(payment_intent_id,7) = 'wallet_'
    THEN (
      request_id IS NOT NULL
      AND payment_intent_id =
          'wallet_' || request_id::text
    )
    ELSE TRUE
  END
);

COMMIT;
