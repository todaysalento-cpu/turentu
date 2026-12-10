BEGIN;
CREATE TABLE today.vetrine (azienda_id uuid PRIMARY KEY REFERENCES today.aziende(id), slug text UNIQUE NOT NULL CHECK(slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'), attiva boolean NOT NULL DEFAULT false, punto_vendita_id uuid NOT NULL, FOREIGN KEY(azienda_id,punto_vendita_id) REFERENCES today.punti_vendita(azienda_id,id));
CREATE TABLE today.checkout_requests (azienda_id uuid NOT NULL, chiave uuid NOT NULL, ordine_id uuid NOT NULL, token_hash text NOT NULL UNIQUE, payload_hash text NOT NULL, PRIMARY KEY(azienda_id,chiave), FOREIGN KEY(azienda_id,ordine_id) REFERENCES today.ordini(azienda_id,id));
COMMIT;
