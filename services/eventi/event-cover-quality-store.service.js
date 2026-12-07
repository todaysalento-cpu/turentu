
export async function saveCoverQuality(
    client,
    assetId,
    quality
) {
    if (!quality) return false;

    const result = await client.query(`
        UPDATE public.event_image_assets
        SET
            technical_score = $2,
            aesthetic_score = $3,
            quality_metrics = $4::jsonb,
            quality_status = $5,
            quality_version = $6,
            quality_analyzed_at = $7,
            original_sha256 = $8,
perceptual_hash = $9,
perceptual_hash_version = $10
        WHERE id = $1
          AND (
              quality_version IS DISTINCT FROM $6
              OR quality_status = 'pending'
              OR quality_status = 'error'
OR perceptual_hash IS NULL
OR perceptual_hash_version IS DISTINCT FROM $10
          )
    `, [
        assetId,
        quality.technicalScore,
        quality.aestheticScore,
        JSON.stringify({
            ...quality.metrics,
            coverage: quality.coverage
        }),
        quality.status,
        quality.version,
        quality.analyzedAt,
        quality.originalSha256,
quality.metrics?.perceptualHash ?? null,
quality.metrics?.perceptualHashVersion ?? null
    ]);

    return result.rowCount > 0;
}
export async function findCachedCoverQuality(
    db,
    originalSha256,
    version
) {
    const { rows } = await db.query(`
        SELECT
            technical_score,
            aesthetic_score,
            quality_metrics,
            quality_status,
            quality_version,
            quality_analyzed_at,
            original_sha256
        FROM public.event_image_assets
        WHERE original_sha256 = $1
          AND quality_version = $2
          AND quality_status = 'technical_complete'
          AND technical_score IS NOT NULL
        ORDER BY quality_analyzed_at DESC
        LIMIT 1
    `, [originalSha256, version]);

    const row = rows[0];

    if (!row) return null;

    return {
        version: row.quality_version,
        status: row.quality_status,
        originalSha256: row.original_sha256,
        technicalScore: row.technical_score,
        aestheticScore: row.aesthetic_score,
        qualityScore: null,
        relevanceScore: null,
        coverage: row.quality_metrics?.coverage ?? 40,
        metrics: row.quality_metrics,
        analyzedAt: row.quality_analyzed_at
    };
}
export async function saveCoverQualitySafely(
    client,
    assetId,
    quality
) {
    if (!quality) return false;

    await client.query(
        'SAVEPOINT cover_quality_save'
    );

    try {
        const saved = await saveCoverQuality(
            client,
            assetId,
            quality
        );

        await client.query(
            'RELEASE SAVEPOINT cover_quality_save'
        );

        return saved;

    } catch (error) {
        await client.query(
            'ROLLBACK TO SAVEPOINT cover_quality_save'
        );

        await client.query(
            'RELEASE SAVEPOINT cover_quality_save'
        );

        console.warn(
            '[COVER QUALITY] Salvataggio non riuscito:',
            error.message
        );

        return false;
    }
}