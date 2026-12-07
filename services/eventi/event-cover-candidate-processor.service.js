import {
    inspectSimilarCovers
} from './event-cover-similarity.service.js';
import {
    downloadCandidateImageForQuality
} from './event-image-download.service.js';

import {
    analyzeEventCover
} from './event-cover-quality-analysis.service.js';

import {
    finishCandidateQualityJob,
    deferCandidateQualityJob
} from './event-cover-candidate-queue.service.js';

export async function processCandidateQualityJob(db, job) {

    const { rows } = await db.query(`
        SELECT
            c.id,
c.evento_id,
            c.immagine_originale_url,
            e.titolo,
            e.categoria,
            e.citta AS localita,
            e.data_inizio,
            s.analisi_ai_abilitata
        FROM public.event_image_candidates c
        JOIN public.eventi e
          ON e.id = c.evento_id
        JOIN public.event_image_sources s
          ON s.id = c.source_id
        WHERE c.id = $1
          AND c.stato IN ('pending','approved')
          AND s.analisi_qualita_abilitata = TRUE
          AND s.download_abilitato = TRUE
          AND s.verificato_il IS NOT NULL
          AND NULLIF(TRIM(s.licenza),'') IS NOT NULL
          AND NULLIF(TRIM(s.condizioni_utilizzo),'') IS NOT NULL
          AND e.stato IN ('approvato','in_attesa')
          AND COALESCE(e.data_fine,e.data_inizio) > NOW()
          AND NULLIF(TRIM(e.immagine_url),'') IS NULL
    `, [job.candidate_id]);

    const candidate = rows[0];

    if (!candidate) {
        await finishCandidateQualityJob(
            db, job.id, 'skipped'
        );
        return;
    }

    const buffer =
        await downloadCandidateImageForQuality(
            candidate.id,
            db
        );

    const { rows: permissions } = await db.query(`
        SELECT
            s.analisi_ai_abilitata
        FROM public.event_image_candidates c
        JOIN public.event_image_sources s
          ON s.id = c.source_id
        JOIN public.eventi e
          ON e.id = c.evento_id
        WHERE c.id = $1
          AND c.immagine_originale_url = $2
          AND c.stato IN ('pending','approved')
          AND s.analisi_qualita_abilitata = TRUE
          AND s.download_abilitato = TRUE
          AND s.verificato_il IS NOT NULL
          AND NULLIF(TRIM(s.licenza),'') IS NOT NULL
          AND NULLIF(TRIM(s.condizioni_utilizzo),'') IS NOT NULL
          AND e.stato IN ('approvato','in_attesa')
          AND COALESCE(e.data_fine,e.data_inizio) > NOW()
          AND NULLIF(TRIM(e.immagine_url),'') IS NULL
    `, [
        candidate.id,
        candidate.immagine_originale_url
    ]);

    if (!permissions.length) {
        await finishCandidateQualityJob(
            db, job.id, 'skipped'
        );
        return;
    }

    const result = await analyzeEventCover(
        db,
        buffer,
        candidate,
        null,
        {
            allowAI:
                permissions[0].analisi_ai_abilitata === true
        }
    );
if (
    process.env.EVENT_COVER_SIMILARITY_ENABLED === 'true'
) {
    try {
        result.metrics.similarity =
            await inspectSimilarCovers(db, {
                eventoId: candidate.evento_id,
                perceptualHash:
                    result.metrics?.perceptualHash
            });
    } catch (error) {
        console.warn(
            '[COVER SIMILARITY]',
            error.message
        );
    }
}
    const saved = await db.query(`
        UPDATE public.event_image_candidates c
        SET
            technical_score = $2,
            aesthetic_score = $3,
            relevance_score = $4,
            quality_score = $5,
            provisional_score = $6,
            quality_coverage = $7,
            quality_status = $8,
            quality_metrics = $9::jsonb,
            quality_version = $10,
            quality_analyzed_at = NOW(),
            perceptual_hash = $12,
            perceptual_hash_version = $13
        WHERE c.id = $1
          AND c.immagine_originale_url = $11
          AND c.stato IN ('pending','approved')
          AND EXISTS (
              SELECT 1
              FROM public.event_image_sources s
              WHERE s.id = c.source_id
                AND s.analisi_qualita_abilitata = TRUE
                AND s.download_abilitato = TRUE
                AND s.verificato_il IS NOT NULL
                AND NULLIF(TRIM(s.licenza),'') IS NOT NULL
                AND NULLIF(TRIM(s.condizioni_utilizzo),'') IS NOT NULL
                AND (
                    $3::smallint IS NULL
                    OR s.analisi_ai_abilitata = TRUE
                )
          )
          AND EXISTS (
              SELECT 1
              FROM public.eventi e
              WHERE e.id = c.evento_id
                AND e.stato IN ('approvato','in_attesa')
                AND COALESCE(e.data_fine,e.data_inizio) > NOW()
                AND NULLIF(TRIM(e.immagine_url),'') IS NULL
          )
    `, [
        candidate.id,
        result.technicalScore,
        result.aestheticScore,
        result.relevanceScore,
        result.qualityScore,
        result.provisionalScore,
        result.coverage,
        result.status,
        JSON.stringify({
            ...result.metrics,
            originalSha256: result.originalSha256
        }),
        job.quality_version,
        candidate.immagine_originale_url,
        result.metrics?.perceptualHash ?? null,
        result.metrics?.perceptualHashVersion ?? null
    ]);

    if (!saved.rowCount) {
        await finishCandidateQualityJob(
            db, job.id, 'skipped'
        );
        return;
    }

    if (result.aiDeferred) {
        await deferCandidateQualityJob(db, job.id);
        return;
    }

    await finishCandidateQualityJob(
        db, job.id, 'completed'
    );

    console.log(
        '[CANDIDATE QUALITY]',
        'ID:', candidate.id,
        'Score:', result.qualityScore,
        'Visivo:', result.visualScore,
        'Classificazione:',
        result.metrics.visualClassification,
        'Provvisorio:', result.provisionalScore,
        'Copertura:', result.coverage,
        'Hash percettivo:',
        result.metrics?.perceptualHash ?? null
    );
}