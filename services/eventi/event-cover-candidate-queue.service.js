import { pool } from '../../db/db.js';

import {
    COVER_QUALITY_VERSION
} from './event-cover-quality.service.js';

export async function enqueueCandidateQualityJobs(
    db = pool,
    limit = 100
) {
    const { rowCount } = await db.query(`
        INSERT INTO public.event_cover_candidate_quality_jobs (
            candidate_id,
            quality_version,
            priorita
        )
        SELECT
            c.id,
            $1,
            COALESCE(c.confidenza,0)
        FROM public.event_image_candidates c
        JOIN public.eventi e
          ON e.id = c.evento_id
        JOIN public.event_image_sources s
          ON s.id = c.source_id
     WHERE c.stato IN ('pending','approved')
  AND s.analisi_qualita_abilitata = TRUE
          AND s.download_abilitato = TRUE
          AND s.verificato_il IS NOT NULL
          AND NULLIF(TRIM(s.licenza),'') IS NOT NULL
          AND e.stato IN ('approvato','in_attesa')
          AND COALESCE(e.data_fine,e.data_inizio) > NOW()
          AND NULLIF(TRIM(e.immagine_url),'') IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.event_cover_candidate_quality_jobs j
              WHERE j.candidate_id = c.id
                AND j.quality_version = $1
          )
        ORDER BY c.confidenza DESC NULLS LAST,c.id
        LIMIT $2
        ON CONFLICT(candidate_id,quality_version)
        DO NOTHING
    `,[COVER_QUALITY_VERSION,limit]);

    return rowCount;
}

export async function claimCandidateQualityJob(
    db = pool
) {
    const { rows } = await db.query(`
        WITH selected AS (
            SELECT id
            FROM public.event_cover_candidate_quality_jobs
            WHERE stato = 'pending'
              AND next_attempt_at <= NOW()
              AND tentativi < 3
              AND quality_version = $1
            ORDER BY priorita DESC,id
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        UPDATE public.event_cover_candidate_quality_jobs j
        SET
            stato = 'running',
            tentativi = tentativi + 1,
            started_at = NOW(),
            updated_at = NOW()
        FROM selected
        WHERE j.id = selected.id
        RETURNING j.*
    `,[COVER_QUALITY_VERSION]);

    return rows[0] ?? null;
}

export async function finishCandidateQualityJob(
    db,
    jobId,
    status = 'completed'
) {
    if (!['completed','skipped'].includes(status)) {
        throw new Error('Stato finale non valido');
    }

    await db.query(`
        UPDATE public.event_cover_candidate_quality_jobs
        SET
            stato = $2,
            errore = NULL,
            completed_at = NOW(),
            updated_at = NOW()
        WHERE id = $1
          AND stato = 'running'
    `,[jobId,status]);
}

export async function deferCandidateQualityJob(
    db,
    jobId
) {
    await db.query(`
        UPDATE public.event_cover_candidate_quality_jobs
        SET
            stato = 'pending',
            tentativi = GREATEST(0,tentativi-1),
            next_attempt_at = NOW() + INTERVAL '1 hour',
            updated_at = NOW()
        WHERE id = $1
          AND stato = 'running'
    `,[jobId]);
}

export async function failCandidateQualityJob(
    db,
    jobId,
    error
) {
    await db.query(`
        UPDATE public.event_cover_candidate_quality_jobs
        SET
            stato = CASE
                WHEN tentativi >= 3 THEN 'error'
                ELSE 'pending'
            END,
            errore = $2,
            next_attempt_at =
                NOW() + INTERVAL '10 minutes',
            updated_at = NOW()
        WHERE id = $1
          AND stato = 'running'
    `,[
        jobId,
        String(error?.message ?? error).slice(0,1000)
    ]);
}

export async function recoverCandidateQualityJobs(
    db = pool
) {
    await db.query(`
        UPDATE public.event_cover_candidate_quality_jobs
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
export async function requeuePartialCandidateQualityJobs(
    db = pool
) {
    if (
        process.env.EVENT_COVER_QUALITY_AI_ENABLED
            !== 'true'
    ) {
        return 0;
    }

    const { rowCount } = await db.query(`
        UPDATE public.event_cover_candidate_quality_jobs j
        SET
            stato = 'pending',
            tentativi = 0,
            errore = NULL,
            started_at = NULL,
            completed_at = NULL,
            next_attempt_at = NOW(),
            updated_at = NOW()
        FROM public.event_image_candidates c
        JOIN public.event_image_sources s
          ON s.id = c.source_id
        JOIN public.eventi e
          ON e.id = c.evento_id
        WHERE j.candidate_id = c.id
          AND j.quality_version = $1
          AND j.stato = 'completed'
          AND c.quality_version = j.quality_version
          AND c.quality_coverage < 100
          AND COALESCE(
                c.quality_metrics->>'aiCompleted',
                'false'
            ) <> 'true'
          AND c.aesthetic_score IS NULL
          AND c.stato IN ('pending','approved')
          AND s.analisi_qualita_abilitata = TRUE
          AND s.analisi_ai_abilitata = TRUE
          AND s.download_abilitato = TRUE
          AND s.verificato_il IS NOT NULL
          AND NULLIF(TRIM(s.licenza),'') IS NOT NULL
          AND e.stato IN ('approvato','in_attesa')
          AND COALESCE(e.data_fine,e.data_inizio) > NOW()
          AND NULLIF(TRIM(e.immagine_url),'') IS NULL
    `,[COVER_QUALITY_VERSION]);

    return rowCount;
}