BEGIN;
ALTER TABLE public.utente ADD COLUMN ambiente_operativo text NOT NULL DEFAULT 'non_classificato';
ALTER TABLE public.veicolo ADD COLUMN ambiente_operativo text NOT NULL DEFAULT 'non_classificato';
ALTER TABLE public.veicolo ADD COLUMN abilitato_commercialmente boolean NOT NULL DEFAULT false;
ALTER TABLE public.utente ADD CONSTRAINT utente_ambiente_operativo_chk CHECK (ambiente_operativo IN ('non_classificato','test','produzione'));
ALTER TABLE public.veicolo ADD CONSTRAINT veicolo_ambiente_operativo_chk CHECK (ambiente_operativo IN ('non_classificato','test','produzione'));
ALTER TABLE public.veicolo ADD CONSTRAINT veicolo_abilitazione_commerciale_chk CHECK (NOT abilitato_commercialmente OR ambiente_operativo = 'produzione');
CREATE INDEX veicolo_production_guard_idx ON public.veicolo (driver_id,ambiente_operativo,abilitato_commercialmente);
COMMIT;
