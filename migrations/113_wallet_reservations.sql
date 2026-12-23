BEGIN;
CREATE TABLE public.wallet_riserve (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  utente_id integer NOT NULL REFERENCES public.utente(id) ON DELETE RESTRICT,
  servizio text NOT NULL CHECK (length(trim(servizio)) > 0),
  riferimento_id text NOT NULL CHECK (length(trim(riferimento_id)) > 0),
  importo_cents bigint NOT NULL CHECK (importo_cents > 0),
  catturato_cents bigint NOT NULL DEFAULT 0,
  stato text NOT NULL DEFAULT 'riservata',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  closed_at timestamptz,
  transazione_id integer UNIQUE REFERENCES public.transazioni_wallet(id) ON DELETE RESTRICT,
  UNIQUE (servizio,riferimento_id),
  CHECK (catturato_cents >= 0 AND catturato_cents <= importo_cents),
  CHECK (
    (stato = 'riservata' AND catturato_cents = 0 AND closed_at IS NULL AND transazione_id IS NULL) OR
    (stato = 'catturata' AND catturato_cents > 0 AND closed_at IS NOT NULL AND transazione_id IS NOT NULL) OR
    (stato IN ('rilasciata','scaduta') AND catturato_cents = 0 AND closed_at IS NOT NULL AND transazione_id IS NULL)
  )
 );
CREATE INDEX wallet_riserve_utente_attive_idx ON public.wallet_riserve(utente_id) WHERE stato = 'riservata';
CREATE INDEX wallet_riserve_scadenza_idx ON public.wallet_riserve(expires_at) WHERE stato = 'riservata' AND expires_at IS NOT NULL;
COMMIT;
