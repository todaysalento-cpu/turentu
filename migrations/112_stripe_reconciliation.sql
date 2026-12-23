BEGIN;

CREATE TABLE public.stripe_reconciliation_anomalies (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_intent_id text NOT NULL,
  anomaly_code text NOT NULL,
  payment_type text,
  amount_received_cents bigint CHECK (amount_received_cents >= 0),
  currency text,
  status text NOT NULL DEFAULT 'pending',
  occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  first_seen_at timestamptz NOT NULL DEFAULT NOW(),
  last_seen_at timestamptz NOT NULL DEFAULT NOW(),
  resolved_at timestamptz,
  resolution_note text,
  CONSTRAINT stripe_reconciliation_status_chk CHECK (status IN ('pending','reviewing','resolved')),
  CONSTRAINT stripe_reconciliation_unique UNIQUE (payment_intent_id, anomaly_code)
);

CREATE INDEX stripe_reconciliation_pending_idx ON public.stripe_reconciliation_anomalies (status,last_seen_at);

COMMIT;
