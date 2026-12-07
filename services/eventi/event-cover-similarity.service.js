import {
    comparePerceptualHashes,
    PERCEPTUAL_HASH_VERSION
} from './event-cover-perceptual.service.js';

export async function inspectSimilarCovers(
    db,
    { eventoId, perceptualHash }
) {
    const empty = {
        status: 'not_available',
        matches: [],
        differentTitles: 0
    };

    if (
        !perceptualHash ||
        !/^[0-9a-f]{16}$/i.test(perceptualHash) ||
        perceptualHash === '0000000000000000' ||
        perceptualHash === 'ffffffffffffffff'
    ) {
        return empty;
    }

    const { rows } = await db.query(`
        SELECT DISTINCT
            e.id AS evento_id,
            e.titolo,
            a.id AS asset_id,
            a.perceptual_hash,
            a.immagine_url
        FROM public.event_image_assets a
        JOIN public.event_image_candidates c
          ON c.asset_id = a.id
        JOIN public.eventi e
          ON e.id = c.evento_id
        WHERE c.stato = 'published'
          AND e.id <> $1
          AND a.perceptual_hash IS NOT NULL
          AND a.perceptual_hash_version = $2
          AND a.perceptual_hash NOT IN (
              '0000000000000000',
              'ffffffffffffffff'
          )
    `, [
        eventoId,
        PERCEPTUAL_HASH_VERSION
    ]);

    const matches = rows
        .map(row => ({
            ...row,
            ...comparePerceptualHashes(
                perceptualHash,
                row.perceptual_hash
            )
        }))
        .filter(row => row.potentiallySimilar)
        .sort((a, b) => a.distance - b.distance);

    const { rows: events } = await db.query(`
        SELECT titolo
        FROM public.eventi
        WHERE id = $1
    `, [eventoId]);

    const normalize = value =>
        String(value ?? '').trim().toLowerCase();

    const currentTitle = normalize(events[0]?.titolo);

    const differentTitles = new Set(
        matches
            .map(row => normalize(row.titolo))
            .filter(title =>
                title && title !== currentTitle
            )
    ).size;

    return {
        status: differentTitles > 0
            ? 'similarity_warning'
            : 'clear',
        matches: matches.slice(0, 20),
        differentTitles
    };
}