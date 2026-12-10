BEGIN;
CREATE TABLE today.import_order_refs (
 azienda_id uuid NOT NULL, source_key text NOT NULL, fingerprint text NOT NULL, ordine_id uuid NOT NULL, registro text NOT NULL, riferimento text NOT NULL,
 PRIMARY KEY(azienda_id,source_key), FOREIGN KEY(azienda_id,ordine_id) REFERENCES today.ordini(azienda_id,id));
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='today_dev') THEN GRANT SELECT,INSERT ON today.import_order_refs TO today_dev; END IF; END $$;
COMMIT;
