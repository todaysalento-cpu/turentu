ALTER TABLE public.ncc_parametri_pianificatore
  ADD COLUMN max_fermate integer NOT NULL DEFAULT 6 CHECK (max_fermate >= 2),
  ADD COLUMN tempo_aggiuntivo_minuti integer NOT NULL DEFAULT 25 CHECK (tempo_aggiuntivo_minuti BETWEEN 0 AND 1440);
