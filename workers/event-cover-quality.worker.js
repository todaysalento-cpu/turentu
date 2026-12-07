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
    analyzeCoverQuality,
    COVER_QUALITY_VERSION
} from '../services/eventi/event-cover-quality.service.js';

import {
    analyzeEventCover
} from '../services/eventi/event-cover-quality-analysis.service.js';

import {
    enqueueCoverQualityJobs,
    claimCoverQualityJob,
    finishCoverQualityJob,
    failCoverQualityJob,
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
          AND quality_version = $1
          AND started_at <
              NOW() - INTERVAL '15 minutes'
    `, [COVER_QUALITY_VERSION]);
}


async function deferJob(db, jobId) {
    await db.query(`
        UPDATE public.event_cover_quality_jobs
        SET
            stato = 'pending',
            tentativi = GREATEST(
                0,
                tentativi - 1
            ),
            next_attempt_at =
                NOW() + INTERVAL '1 hour',
            updated_at = NOW()
        WHERE id = $1
          AND stato = 'running'
    `, [jobId]);
}


async function checkAIPermission(
    db,
    eventId,
    assetId,
    imageUrl
) {
    const { rows } = await db.query(`
        SELECT EXISTS (
            SELECT 1

            FROM public.event_image_candidates c

            JOIN public.event_image_sources s
              ON s.id = c.source_id

            JOIN public.event_image_assets a
              ON a.id = c.asset_id

            JOIN public.eventi e
              ON e.id = c.evento_id

            WHERE c.evento_id = $1
              AND c.asset_id = $2
              AND a.immagine_url = $3
              AND e.immagine_url = $3

              AND e.stato = 'approvato'

              AND COALESCE(
                  e.data_fine,
                  e.data_inizio
              ) > NOW()

              AND c.stato = 'published'
              AND c.diritti_verificati = TRUE

              AND s.download_abilitato = TRUE
              AND s.analisi_qualita_abilitata = TRUE
              AND s.analisi_ai_abilitata = TRUE

              AND s.verificato_il IS NOT NULL

              AND NULLIF(
                  TRIM(s.licenza),
                  ''
              ) IS NOT NULL

              AND NULLIF(
                  TRIM(s.condizioni_utilizzo),
                  ''
              ) IS NOT NULL

        ) AS authorized
    `, [
        eventId,
        assetId,
        imageUrl
    ]);

    return rows[0]?.authorized === true;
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

            a.quality_version
                AS asset_quality_version

        FROM public.eventi e

        JOIN public.event_image_assets a
          ON a.immagine_url = e.immagine_url

        WHERE e.id = $1
          AND e.immagine_url = $2
          AND e.stato = 'approvato'

          AND COALESCE(
              e.data_fine,
              e.data_inizio
          ) > NOW()

        LIMIT 1
    `, [
        job.evento_id,
        job.immagine_url
    ]);

    const event = rows[0];

    if (!event) {
        await finishCoverQualityJob(
            job.id,
            'skipped',
            db
        );

        return;
    }


    // Scaricamento della copertina pubblicata.

    const buffer =
        await downloadPublishedCover(
            event.immagine_url
        );


    // Riutilizzo esclusivamente delle metriche
    // tecniche compatibili con la versione V3.

    let technical;

    if (
        event.technical_score != null &&
        event.quality_metrics &&
        ['3.0.0', COVER_QUALITY_VERSION].includes(event.asset_quality_version) &&
        ['resolutionScore', 'cropScore', 'sharpnessScore'].every(key => Number.isFinite(event.quality_metrics[key]) && event.quality_metrics[key] >= 0 && event.quality_metrics[key] <= 100)
    ) {
        technical = {
            technicalScore:
                event.technical_score,

            originalSha256:
                event.original_sha256,

            metrics: {
                ...event.quality_metrics
            }
        };
    } else {
        technical =
            await analyzeCoverQuality(buffer);

        technical.metrics.analysisSource =
            'published_optimized_image';

        technical.originalSha256 = null;
    }


    // Hash percettivo per riconoscimento
    // di immagini uguali o simili.

    let perceptualHash =
        event.perceptual_hash;

    if (
        !perceptualHash ||
        event.perceptual_hash_version !==
            PERCEPTUAL_HASH_VERSION
    ) {
        perceptualHash =
            await calculatePerceptualHash(
                buffer
            );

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

    technical.metrics.perceptualHash =
        perceptualHash;

    technical.metrics.perceptualHashVersion =
        PERCEPTUAL_HASH_VERSION;


    // Verifica autorizzazioni prima
    // dell'invio dell'immagine all'AI.

    let allowAI = false;

    if (
        process.env.EVENT_COVER_QUALITY_AI_ENABLED
            === 'true'
    ) {
        allowAI = await checkAIPermission(
            db,
            event.id,
            event.asset_id,
            event.immagine_url
        );
    }


    // Motore centralizzato Cover Quality V3.

    const result = await analyzeEventCover(
        db,
        buffer,
        event,
        technical,
        { allowAI }
    );


    // Ricontrollo delle autorizzazioni prima
    // di memorizzare un risultato AI.

    if (result.metrics.aiCompleted) {
        const stillAuthorized =
            await checkAIPermission(
                db,
                event.id,
                event.asset_id,
                event.immagine_url
            );

        if (!stillAuthorized) {
            await deferJob(db, job.id);

            console.warn(
                '[COVER QUALITY V3.1]',
                'Autorizzazione modificata:',
                event.id
            );

            return;
        }
    }


    // Salvataggio delle metriche V3.
    // Le nuove informazioni sono nel JSONB.

    const saved = await db.query(`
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

              AND COALESCE(
                  data_fine,
                  data_inizio
              ) > NOW()
        )

        ON CONFLICT (
            evento_id,
            immagine_url,
            quality_version
        )

        DO UPDATE SET

            original_sha256 =
                EXCLUDED.original_sha256,

            technical_score =
                EXCLUDED.technical_score,

            aesthetic_score =
                EXCLUDED.aesthetic_score,

            relevance_score =
                EXCLUDED.relevance_score,

            quality_score =
                EXCLUDED.quality_score,

            provisional_score =
                EXCLUDED.provisional_score,

            coverage =
                EXCLUDED.coverage,

            quality_status =
                EXCLUDED.quality_status,

            quality_metrics =
                EXCLUDED.quality_metrics,

            analyzed_at = NOW()

    `, [
        event.id,
        event.immagine_url,
        job.quality_version,
        result.originalSha256,
        result.technicalScore,
        result.aestheticScore,
        result.relevanceScore,
        result.qualityScore,
        result.provisionalScore,
        result.coverage,
        result.status,
        JSON.stringify(result.metrics)
    ]);

    if (!saved.rowCount) {
        await finishCoverQualityJob(
            job.id,
            'skipped',
            db
        );

        return;
    }


    // Se il budget AI e' esaurito, conserva
    // l'analisi tecnica e riprova in seguito.

    if (result.aiDeferred) {
        await deferJob(db, job.id);

        console.log(
            '[COVER QUALITY V3.1]',
            'Evento:', event.id,
            'Analisi tecnica salvata.',
            'AI rinviata per budget.'
        );

        return;
    }


    await finishCoverQualityJob(
        job.id,
        'completed',
        db
    );

    console.log(
        '[COVER QUALITY V3.1]',

        'Evento:',
        event.id,

        'Tecnico:',
        result.technicalScore,

        'Visivo:',
        result.visualScore,

        'Estetica:',
        result.aestheticScore,

        'Pertinenza:',
        result.relevanceScore,

        'Miniatura:',
        result.metrics.thumbnailClarityScore ??
            result.metrics.thumbnailReadabilityScore,

        'Classificazione:',
        result.metrics.visualClassification,

        'Origine punteggio:',
        result.metrics.visualSource,

        'Complessivo:',
        result.qualityScore,

        'Provvisorio:',
        result.provisionalScore,

        'Copertura:',
        result.coverage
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


        // Recupero elaborazioni interrotte.

        await recoverInterruptedJobs(client);

        await recoverCandidateQualityJobs(client);


        // Prima le copertine gia' pubblicate.

        await enqueueCoverQualityJobs(
            client,
            100
        );

        await requeuePartialCoverQualityJobs(
            client
        );

        for (
            let i = 0;
            i < BATCH_SIZE;
            i++
        ) {
            const job =
                await claimCoverQualityJob(client);

            if (!job) break;

            try {
                await processJob(client, job);

            } catch (error) {
                console.error(
                    '[COVER QUALITY V3.1]',
                    'Job:',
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


        // Successivamente le immagini candidate.

        await enqueueCandidateQualityJobs(
            client,
            100
        );

        await requeuePartialCandidateQualityJobs(
            client
        );

        for (
            let i = 0;
            i < BATCH_SIZE;
            i++
        ) {
            const job =
                await claimCandidateQualityJob(
                    client
                );

            if (!job) break;

            try {
                await processCandidateQualityJob(
                    client,
                    job
                );

            } catch (error) {
                console.error(
                    '[CANDIDATE QUALITY V3.1]',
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

    } catch (error) {

        console.error(
            '[COVER QUALITY V3.1] Worker:',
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

    console.log(
        '[COVER QUALITY V3.1] Worker avviato.',
        'Versione:',
        COVER_QUALITY_VERSION
    );

    const timer = setInterval(
        () => void runWorker(),
        INTERVAL
    );

    timer.unref();

    void runWorker();
}