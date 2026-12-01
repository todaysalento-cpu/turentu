BEGIN;

ALTER TABLE public.ncc_parametri_pianificatore

ADD COLUMN anticipo_aeroporto_minuti integer
NOT NULL DEFAULT 90
CHECK (anticipo_aeroporto_minuti BETWEEN 0 AND 1440),

ADD COLUMN anticipo_extra_aeroporto_minuti integer
NOT NULL DEFAULT 30
CHECK (anticipo_extra_aeroporto_minuti BETWEEN 0 AND 1440),

ADD COLUMN preparazione_arrivo_aeroporto_minuti integer
NOT NULL DEFAULT 40
CHECK (preparazione_arrivo_aeroporto_minuti BETWEEN 0 AND 1440),

ADD COLUMN attesa_passeggero_aeroporto_minuti integer
NOT NULL DEFAULT 30
CHECK (attesa_passeggero_aeroporto_minuti BETWEEN 0 AND 1440),

ADD COLUMN durata_fermata_minuti integer
NOT NULL DEFAULT 2
CHECK (durata_fermata_minuti BETWEEN 0 AND 1440),

ADD COLUMN raggio_km double precision
NOT NULL DEFAULT 5
CHECK (raggio_km BETWEEN 0 AND 1000),

ADD COLUMN deviazione_massima double precision
NOT NULL DEFAULT 0.25
CHECK (deviazione_massima BETWEEN 0 AND 1);

COMMIT;