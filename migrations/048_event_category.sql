BEGIN;

ALTER TABLE public.eventi
    ADD COLUMN IF NOT EXISTS categoria_originale TEXT,
    ADD COLUMN IF NOT EXISTS categoria_normalizzata VARCHAR(40),
    ADD COLUMN IF NOT EXISTS sottocategoria_normalizzata VARCHAR(100),
    ADD COLUMN IF NOT EXISTS categoria_confidence SMALLINT,
    ADD COLUMN IF NOT EXISTS categoria_metodo VARCHAR(30),
    ADD COLUMN IF NOT EXISTS categoria_bloccata BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS categoria_versione VARCHAR(20);

CREATE OR REPLACE FUNCTION public.turentu_classifica_evento(
    p_categoria TEXT,
    p_titolo TEXT,
    p_descrizione TEXT
)
RETURNS TABLE (
    categoria TEXT,
    sottocategoria TEXT,
    confidence SMALLINT,
    metodo TEXT
)
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    c TEXT := LOWER(BTRIM(COALESCE(p_categoria, '')));
    t TEXT := LOWER(COALESCE(p_titolo, ''));
    d TEXT := LOWER(COALESCE(p_descrizione, ''));
BEGIN
    categoria := 'Altro';
    sottocategoria := NULL;
    confidence := 0;
    metodo := 'da_verificare';

    CASE c
        WHEN 'teatro' THEN categoria := 'Teatro';
        WHEN 'prosa' THEN
            categoria := 'Teatro';
            sottocategoria := 'Prosa';
        WHEN 'la scena dei ragazzi' THEN
            categoria := 'Teatro';
            sottocategoria := 'Teatro ragazzi';
        WHEN 'danza' THEN
            categoria := 'Teatro';
            sottocategoria := 'Danza';
        WHEN 'concerto' THEN
            categoria := 'Musica';
            sottocategoria := 'Concerti';
        WHEN 'musica' THEN categoria := 'Musica';
        WHEN 'sport' THEN categoria := 'Sport';
        WHEN 'food' THEN categoria := 'Food';
        WHEN 'festival' THEN categoria := 'Festival';
        WHEN 'cultura' THEN categoria := 'Cultura';
        WHEN 'cinema' THEN categoria := 'Cinema';
        WHEN 'mostre' THEN categoria := 'Mostre';
        WHEN 'esperienze' THEN categoria := 'Esperienze';
        WHEN 'nightlife' THEN categoria := 'Nightlife';
        WHEN 'tradizioni' THEN categoria := 'Tradizioni';
        WHEN 'natale' THEN
            categoria := 'Tradizioni';
            sottocategoria := 'Natale';
        WHEN 'festa patronale' THEN
            categoria := 'Tradizioni';
            sottocategoria := 'Feste patronali';
        ELSE NULL;
    END CASE;

    IF categoria <> 'Altro' THEN
        confidence := 100;
        metodo := 'dizionario';
        RETURN NEXT;
        RETURN;
    END IF;

    IF t ~ '(proiezione.*film|anteprima.*film)' THEN
        categoria := 'Cinema';
        sottocategoria := 'Proiezioni';

    ELSIF t ~ '(presentazione.*libro|presentazione.*graphic novel)' THEN
        categoria := 'Cultura';
        sottocategoria := 'Libri';

    ELSIF t ~ '(santa messa|via crucis|celebrazione foraniale)' THEN
        categoria := 'Tradizioni';
        sottocategoria := 'Eventi religiosi';

    ELSIF t ~ '(laboratorio.*teatro|laboratorio.*teatrale)' THEN
        categoria := 'Teatro';
        sottocategoria := 'Laboratori';

    ELSIF t ~ '(capodanno)' THEN
        categoria := 'Tradizioni';
        sottocategoria := 'Capodanno';

    ELSIF t ~ '(laboratorio)' AND d ~ '(laboratorio teatrale)' THEN
        categoria := 'Teatro';
        sottocategoria := 'Laboratori';
        confidence := 75;
        metodo := 'descrizione';
        RETURN NEXT;
        RETURN;

    END IF;

    IF categoria <> 'Altro' THEN
        confidence := 90;
        metodo := 'titolo';
    END IF;

    RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.turentu_normalizza_categoria_evento()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    classificazione RECORD;
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.categoria_originale :=
            COALESCE(NEW.categoria_originale, NEW.categoria);
    ELSE
        NEW.categoria_originale :=
            COALESCE(OLD.categoria_originale, OLD.categoria);
    END IF;

    IF NEW.categoria_bloccata THEN
        RETURN NEW;
    END IF;

    SELECT *
    INTO classificazione
    FROM public.turentu_classifica_evento(
        NEW.categoria,
        NEW.titolo,
        NEW.descrizione
    );

    NEW.categoria_normalizzata :=
        classificazione.categoria;

    NEW.sottocategoria_normalizzata :=
        classificazione.sottocategoria;

    NEW.categoria_confidence :=
        classificazione.confidence;

    NEW.categoria_metodo :=
        classificazione.metodo;

    NEW.categoria_versione := '1.0.0';

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS
    turentu_event_category_trigger
    ON public.eventi;

CREATE TRIGGER turentu_event_category_trigger
BEFORE INSERT OR UPDATE OF
    categoria,
    titolo,
    descrizione,
    categoria_bloccata
ON public.eventi
FOR EACH ROW
EXECUTE FUNCTION
    public.turentu_normalizza_categoria_evento();

CREATE INDEX IF NOT EXISTS
    idx_eventi_categoria_normalizzata
ON public.eventi (
    categoria_normalizzata,
    data_inizio
)
WHERE stato = 'approvato';
UPDATE public.eventi
SET categoria = categoria
WHERE categoria_bloccata = FALSE
AND categoria_versione IS DISTINCT FROM '1.0.0';
COMMIT;