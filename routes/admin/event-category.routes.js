
const CATEGORIE = new Set([
    'Musica', 'Teatro', 'Sport', 'Food',
    'Festival', 'Cinema', 'Cultura', 'Mostre',
    'Tradizioni', 'Esperienze', 'Nightlife', 'Altro'
]);

const idValido = id =>
    /^[1-9][0-9]{0,9}$/.test(String(id)) &&
    Number(id) <= 2147483647;

const CAMPI = `
    id, categoria, categoria_originale,
    categoria_normalizzata,
    sottocategoria_normalizzata,
    categoria_confidence,
    categoria_metodo,
    categoria_bloccata,
    categoria_versione
`;

const CONCORRENZA = `
    AND categoria_normalizzata IS NOT DISTINCT FROM $2::text
    AND sottocategoria_normalizzata IS NOT DISTINCT FROM $3::text
    AND categoria_bloccata = $4::boolean
`;

function statoValido(stato) {
    return stato &&
        (stato.categoria === null ||
            CATEGORIE.has(stato.categoria)) &&
        (stato.sottocategoria === null ||
            (typeof stato.sottocategoria === 'string' &&
             stato.sottocategoria.length <= 100)) &&
        typeof stato.bloccata === 'boolean';
}

export function registraCategorieEventi(router, { db }) {

    // Salvataggio manuale e protezione automatica
    router.patch('/catalogo/:id/categoria',
        async (req, res, next) => {
        try {
            const { id } = req.params;
            const {
                categoria,
                sottocategoria = null,
                statoAtteso
            } = req.body ?? {};

            if (!idValido(id) ||
                !CATEGORIE.has(categoria) ||
                !statoValido(statoAtteso) ||
                !(sottocategoria === null ||
                    (typeof sottocategoria === 'string' &&
                     sottocategoria.trim().length <= 100))) {
                return res.status(400).json({
                    message: 'Dati categoria non validi.'
                });
            }

            const { rows } = await db.query(`
                UPDATE public.eventi
                SET categoria_normalizzata = $5,
                    sottocategoria_normalizzata = $6,
                    categoria_bloccata = TRUE,
                    categoria_confidence = 100,
                    categoria_metodo = 'manuale',
                    categoria_versione = '1.0.0'
                WHERE id = $1
                  AND stato IN ('in_attesa','approvato')
                  ${CONCORRENZA}
                RETURNING ${CAMPI}
            `, [
                Number(id),
                statoAtteso.categoria,
                statoAtteso.sottocategoria,
                statoAtteso.bloccata,
                categoria,
                sottocategoria?.trim() || null
            ]);

            if (!rows.length) {
                return res.status(409).json({
                    message: 'Evento cambiato o non disponibile. Aggiorna il catalogo.'
                });
            }

            return res.json({
                success: true,
                data: rows[0]
            });
        } catch (error) {
            return next(error);
        }
    });

    // Ripristino esplicito della classificazione automatica
    router.post('/catalogo/:id/categoria/riclassifica',
        async (req, res, next) => {
        try {
            const { id } = req.params;
            const { statoAtteso } = req.body ?? {};

            if (!idValido(id) ||
                !statoValido(statoAtteso)) {
                return res.status(400).json({
                    message: 'Dati evento non validi.'
                });
            }

            const { rows } = await db.query(`
                UPDATE public.eventi
                SET categoria_bloccata = FALSE
                WHERE id = $1
                  AND stato IN ('in_attesa','approvato')
                  ${CONCORRENZA}
                RETURNING ${CAMPI}
            `, [
                Number(id),
                statoAtteso.categoria,
                statoAtteso.sottocategoria,
                statoAtteso.bloccata
            ]);

            if (!rows.length) {
                return res.status(409).json({
                    message: 'Evento cambiato o non disponibile. Aggiorna il catalogo.'
                });
            }

            return res.json({
                success: true,
                data: rows[0]
            });
        } catch (error) {
            return next(error);
        }
    });

    // Riclassificazione massiva degli eventi selezionati
    router.post('/catalogo/categorie/riclassifica',
        async (req, res, next) => {
        try {
            const { ids } = req.body ?? {};

            if (!Array.isArray(ids) ||
                ids.length === 0 ||
                ids.length > 100 ||
                !ids.every(idValido)) {
                return res.status(400).json({
                    message: 'Selezionare da 1 a 100 eventi validi.'
                });
            }

            const unici = [...new Set(ids.map(Number))];

            const { rows } = await db.query(`
                UPDATE public.eventi
                SET categoria_bloccata = FALSE
                WHERE id = ANY($1::integer[])
                  AND categoria_bloccata = FALSE
                  AND stato IN ('in_attesa','approvato')
                RETURNING ${CAMPI}
            `, [unici]);

            const aggiornati = new Set(
                rows.map(e => Number(e.id))
            );

            return res.json({
                success: true,
                richiesti: unici.length,
                aggiornati: rows.length,
                ignorati: unici.length - rows.length,
                ids_ignorati: unici.filter(
                    id => !aggiornati.has(id)
                ),
                data: rows
            });
        } catch (error) {
            return next(error);
        }
    });
}
