import {
    calculatePerceptualHash,
    PERCEPTUAL_HASH_VERSION
} from '../services/eventi/event-cover-perceptual.service.js';
import {
    enqueueCandidateQualityJobs,
    claimCandidateQualityJob,
    failCandidateQualityJob,
    recoverCandidateQualityJobs,
requeuePartialCandidateQualityJobs
} from '../services/eventi/event-cover-candidate-queue.service.js';

import {
    processCandidateQualityJob
} from '../services/eventi/event-cover-candidate-processor.service.js';
import { pool } from '../db/db.js';

import {
    analyzeCoverQuality
} from '../services/eventi/event-cover-quality.service.js';

import {
    analyzeCoverAesthetics
} from '../services/eventi/event-cover-quality-ai.service.js';

import {
    calculateCoverQualityScore
} from '../services/eventi/event-cover-quality-score.service.js';

import {
    enqueueCoverQualityJobs,
    claimCoverQualityJob,
    finishCoverQualityJob,
    failCoverQualityJob,
    reserveCoverQualityAIRequest,
requeuePartialCoverQualityJobs
} from '../services/eventi/event-cover-quality-queue.service.js';

import {
    downloadPublishedCover
} from '../services/eventi/event-cover-quality-download.service.js';

const LOCK_ID = 274047;
const INTERVAL = 60000;
const BATCH_SIZE = 5;

let running = false;
let started = false;

async function recoverInterruptedJobs(db) {
    await db.query(`
        UPDATE public.event_cover_quality_jobs
        SET
            stato = CASE
                WHEN tentativi >= 3 THEN 'error'
                ELSE 'pending'
            END,
            errore = 'Analisi interrotta',
            next_attempt_at = NOW(),
            updated_at = NOW()
        WHERE stato = 'running'
          AND started_at < NOW() - INTERVAL '15 minutes'
    `);
}

async function deferJob(db, jobId) {
    await db.query(`
        UPDATE public.event_cover_quality_jobs
        SET
            stato = 'pending',
            tentativi = GREATEST(0, tentativi - 1),
            next_attempt_at = NOW() + INTERVAL '1 hour',
            updated_at = NOW()
        WHERE id = $1
          AND stato = 'running'
    `, [jobId]);
}

async function processJob(db, job) {
    const { rows } = await db.query(`
        SELECT
            e.id,
            e.titolo,
            e.categoria,
            e.citta AS localita,
            e.data_inizio,
            e.immagine_url,
a.id AS asset_id,
a.perceptual_hash,
a.perceptual_hash_version,
            a.technical_score,
            a.quality_metrics,
            a.original_sha256,
            a.quality_version AS asset_quality_version,

EXISTS (
    SELECT 1
    FROM public.event_image_candidates c
    JOIN public.event_image_sources s
      ON s.id = c.source_id
    WHERE c.evento_id = e.id
      AND c.asset_id = a.id
      AND c.stato = 'published'
      AND c.diritti_verificati = TRUE
      AND s.download_abilitato = TRUE
      AND s.analisi_qualita_abilitata = TRUE
      AND s.analisi_ai_abilitata = TRUE
      AND s.verificato_il IS NOT NULL
      AND NULLIF(TRIM(s.licenza), '') IS NOT NULL
      AND NULLIF(TRIM(s.condizioni_utilizzo), '') IS NOT NULL
) AS ai_authorized
        FROM public.eventi e
        JOIN public.event_image_assets a
          ON a.immagine_url = e.immagine_url
        WHERE e.id = $1
          AND e.immagine_url = $2
          AND e.stato = 'approvato'
          AND COALESCE(e.data_fine,e.data_inizio) > NOW()
        LIMIT 1
    `, [
        job.evento_id,
        job.immagine_url
    ]);

    const event = rows[0];

    if (!event) {
        await finishCoverQualityJob(
            job.id, 'skipped', db
        );
        return;
    }

    const buffer = await downloadPublishedCover(
        event.immagine_url
    );

    let technical;

    if (
        event.technical_score != null &&
        event.quality_metrics &&
        event.asset_quality_version === job.quality_version
    ) {
        technical = {
            technicalScore: event.technical_score,
            originalSha256: event.original_sha256,
            metrics: event.quality_metrics
        };
    } else {
        technical = await analyzeCoverQuality(buffer);

        technical.metrics.analysisSource =
            'published_optimized_image';

        // L'hash della copia ottimizzata non e'
        // necessariamente quello dell'originale.
        technical.originalSha256 = null;
    }
let perceptualHash = event.perceptual_hash;

if (
    !perceptualHash ||
    event.perceptual_hash_version !== PERCEPTUAL_HASH_VERSION
) {
    perceptualHash =
        await calculatePerceptualHash(buffer);

    await db.query(`
        UPDATE public.event_image_assets
        SET
            perceptual_hash = $2,
            perceptual_hash_version = $3
        WHERE id = $1
    `, [
        event.asset_id,
        perceptualHash,
        PERCEPTUAL_HASH_VERSION
    ]);
}
    let ai = null;

 if (
    process.env.EVENT_COVER_QUALITY_AI_ENABLED
        === 'true' &&
    event.ai_authorized === true
) {
        const reserved =
            await reserveCoverQualityAIRequest(db);

        if (!reserved) {
            await deferJob(db, job.id);
            return;
        }

        ai = await analyzeCoverAesthetics(
            buffer,
            event
        );
    }

    const metrics = {
        ...technical.metrics,
perceptualHash,
perceptualHashVersion: PERCEPTUAL_HASH_VERSION,
        aestheticScore:
            ai?.aestheticScore ?? null,

        watermarkScore:
            ai?.watermarkScore ?? null,

        graphicBalanceScore:
            ai?.graphicBalanceScore ?? null,

        relevanceScore:
            ai?.relevanceScore ?? null,

        aestheticReason:
            ai?.reason ?? null,

        relevanceReason:
            ai?.relevanceReason ?? null,

        aiModel:
            ai?.model ?? null,

        aiUsage:
            ai?.usage ?? null
    };

    const score = calculateCoverQualityScore(metrics);

    await db.query(`
        INSERT INTO public.event_cover_quality_results (
            evento_id,
            immagine_url,
            quality_version,
            original_sha256,
            technical_score,
            aesthetic_score,
            relevance_score,
            quality_score,
            provisional_score,
            coverage,
            quality_status,
            quality_metrics,
            analyzed_at
        )
        SELECT
            $1,$2,$3,$4,$5,$6,$7,
            $8,$9,$10,$11,$12::jsonb,NOW()
        WHERE EXISTS (
            SELECT 1
            FROM public.eventi
            WHERE id = $1
              AND immagine_url = $2
              AND stato = 'approvato'
        )
        ON CONFLICT (
            evento_id,
            immagine_url,
            quality_version
        )
        DO UPDATE SET
            original_sha256 = EXCLUDED.original_sha256,
            technical_score = EXCLUDED.technical_score,
            aesthetic_score = EXCLUDED.aesthetic_score,
            relevance_score = EXCLUDED.relevance_score,
            quality_score = EXCLUDED.quality_score,
            provisional_score = EXCLUDED.provisional_score,
            coverage = EXCLUDED.coverage,
            quality_status = EXCLUDED.quality_status,
            quality_metrics = EXCLUDED.quality_metrics,
            analyzed_at = NOW()
    `, [
        event.id,
        event.immagine_url,
        job.quality_version,
        technical.originalSha256,
        technical.technicalScore,
        ai?.aestheticScore ?? null,
        ai?.relevanceScore ?? null,
        score.qualityScore,
        score.provisionalScore,
        score.coverage,
        score.status,
        JSON.stringify(metrics)
    ]);

    await finishCoverQualityJob(
        job.id, 'completed', db
    );

    console.log(
        '[COVER QUALITY]',
        'Evento:', event.id,
        'Score:', score.qualityScore,
        'Provvisorio:', score.provisionalScore,
        'Copertura:', score.coverage
    );
}

async function runWorker() {
    if (running) return;

    running = true;

    let client;
    let locked = false;
    let releaseError;

    try {
        client = await pool.connect();

        const { rows } = await client.query(
            'SELECT pg_try_advisory_lock($1) AS locked',
            [LOCK_ID]
        );

        locked = rows[0]?.locked === true;

        if (!locked) return;

        await recoverInterruptedJobs(client);
await recoverCandidateQualityJobs(client);

await enqueueCandidateQualityJobs(client,100);
await requeuePartialCandidateQualityJobs(client);

for (let i = 0; i < BATCH_SIZE; i++) {
    const job =
        await claimCandidateQualityJob(client);

    if (!job) break;

    try {
        await processCandidateQualityJob(
            client,
            job
        );
    } catch (error) {
        console.error(
            '[CANDIDATE QUALITY]',
            job.id,
            error.message
        );

        await failCandidateQualityJob(
            client,
            job.id,
            error
        );
    }
}

        await enqueueCoverQualityJobs(client, 100);
await requeuePartialCoverQualityJobs(client);

        for (let i = 0; i < BATCH_SIZE; i++) {
            const job =
                await claimCoverQualityJob(client);

            if (!job) break;

            try {
                await processJob(client, job);
            } catch (error) {
                console.error(
                    '[COVER QUALITY] Job:',
                    job.id,
                    error.message
                );

                await failCoverQualityJob(
                    job.id,
                    error,
                    client
                );
            }
        }

    } catch (error) {
        console.error(
            '[COVER QUALITY] Worker:',
            error.message
        );
    } finally {
        if (client) {
            if (locked) {
                try {
                    await client.query(
                        'SELECT pg_advisory_unlock($1)',
                        [LOCK_ID]
                    );
                } catch (error) {
                    releaseError = error;
                }
            }

            client.release(releaseError);
        }

        running = false;
    }
}

export function startEventCoverQualityWorker() {
    if (
        started ||
        process.env.EVENT_COVER_QUALITY_ENABLED
            !== 'true' ||
        process.env.EVENT_COVER_QUALITY_WORKER_ENABLED
            !== 'true'
    ) {
        return;
    }

    started = true;

    console.log('[COVER QUALITY] Worker avviato');

    const timer = setInterval(
        () => void runWorker(),
        INTERVAL
    );

    timer.unref();

    void runWorker();
}
