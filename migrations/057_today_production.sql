BEGIN;
CREATE INDEX today_ordini_produzione_idx ON today.ordini(azienda_id,punto_vendita_id,consegna_il,stato);
COMMIT;
