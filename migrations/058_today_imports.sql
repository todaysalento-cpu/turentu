BEGIN;

CREATE TABLE today.import_batches (
  id uuid PRIMARY KEY,
  azienda_id uuid NOT NULL REFERENCES today.aziende(id),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  source_name text NOT NULL,
  tipo text NOT NULL CHECK (tipo IN ('catalog','customers')),
  creato_da integer REFERENCES public.utente(id) ON DELETE SET NULL,
  risultato jsonb NOT NULL DEFAULT '{}'::jsonb,
  creato_il timestamptz NOT NULL DEFAULT now(),
  UNIQUE (azienda_id, id),
  UNIQUE (azienda_id, fingerprint)
);

CREATE TABLE today.import_records (
  id uuid PRIMARY KEY,
  azienda_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  entity_type text NOT NULL CHECK (entity_type IN ('variante','cliente')),
  source_key text NOT NULL,
  target_id uuid NOT NULL,
  creato_il timestamptz NOT NULL DEFAULT now(),
  UNIQUE (azienda_id, entity_type, source_key),
  FOREIGN KEY (azienda_id, batch_id)
    REFERENCES today.import_batches(azienda_id, id) ON DELETE CASCADE
);

CREATE INDEX today_import_batches_created_idx
  ON today.import_batches(azienda_id, creato_il DESC);
CREATE INDEX today_import_records_target_idx
  ON today.import_records(azienda_id, entity_type, target_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON today.import_batches TO today_dev;
GRANT SELECT, INSERT, UPDATE, DELETE ON today.import_records TO today_dev;

COMMIT;
