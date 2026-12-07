export async function inspectCoverReuse(
    db,
    {
        eventoId,
        originalUrl = null,
        assetHash = null
    }
) {
    const { rows } = await db.query(`
        WITH current_event AS (
            SELECT id, LOWER(TRIM(titolo)) AS titolo
            FROM public.eventi
            WHERE id = $1
        ),
        matched_events AS (
            SELECT DISTINCT
                e.id,
                LOWER(TRIM(e.titolo)) AS titolo
            FROM public.event_image_candidates c
            JOIN public.eventi e
              ON e.id = c.evento_id
            LEFT JOIN public.event_image_assets a
              ON a.id = c.asset_id
            WHERE c.stato = 'published'
              AND e.id <> $1
              AND (
                  (
                      $2::text IS NOT NULL
                      AND c.immagine_originale_url = $2
                  )
                  OR
                  (
                      $3::text IS NOT NULL
                      AND a.sha256 = $3
                  )
              )
        )
        SELECT
            COUNT(DISTINCT m.id)::integer
                AS related_events,
            COUNT(DISTINCT m.titolo) FILTER (
                WHERE m.titolo <> ce.titolo
            )::integer AS different_titles
        FROM current_event ce
        LEFT JOIN matched_events m ON TRUE
        GROUP BY ce.id, ce.titolo
    `, [
        eventoId,
        originalUrl,
        assetHash
    ]);

    if (!rows.length) {
        throw new Error('Evento non trovato');
    }

    const relatedEvents =
        rows[0].related_events;

    const differentTitles =
        rows[0].different_titles;

    let status = 'clear';

    if (differentTitles >= 4) {
        status = 'blocked';
    } else if (differentTitles >= 2) {
        status = 'review_required';
    } else if (differentTitles >= 1) {
        status = 'warning';
    }

    return {
        status,
        relatedEvents,
        differentTitles,
        blocked: status === 'blocked'
    };
}