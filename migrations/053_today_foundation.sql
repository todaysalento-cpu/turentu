BEGIN;
CREATE SCHEMA today;
CREATE TABLE today.aziende (
 id uuid PRIMARY KEY, nome text NOT NULL CHECK (length(trim(nome)) BETWEEN 1 AND 160),
 creata_il timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE today.aziende_utenti (
 azienda_id uuid NOT NULL REFERENCES today.aziende(id),
 utente_id integer NOT NULL REFERENCES public.utente(id) ON DELETE CASCADE,
 ruolo text NOT NULL CHECK (ruolo IN ('titolare','responsabile','collaboratore','produzione','consegne')),
 PRIMARY KEY (azienda_id,utente_id)
);
CREATE INDEX ON today.aziende_utenti(utente_id);
CREATE TABLE today.punti_vendita (
 id uuid PRIMARY KEY, azienda_id uuid NOT NULL REFERENCES today.aziende(id),
 nome text NOT NULL CHECK (length(trim(nome)) BETWEEN 1 AND 160), indirizzo text NOT NULL,
 creata_il timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON today.punti_vendita(azienda_id);
COMMIT;
