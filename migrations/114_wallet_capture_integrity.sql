BEGIN;
CREATE UNIQUE INDEX wallet_capture_reservation_unique_idx
ON public.transazioni_wallet(riferimento_id)
WHERE tipo = 'CATTURA_RISERVA' AND riferimento_id IS NOT NULL;
ALTER TABLE public.transazioni_wallet
ADD CONSTRAINT wallet_capture_integrity_chk
CHECK (tipo <> 'CATTURA_RISERVA' OR (utente_id IS NOT NULL AND riferimento_id IS NOT NULL AND length(trim(riferimento_id)) > 0 AND importo < 0 AND importo = round(importo,2)));
COMMIT;
