
import { pool } from '../../db/db.js';
import {
    COVER_QUALITY_VERSION
} from './event-cover-quality.service.js';

export async function enqueueCoverQualityJobs(
    db = pool,
    limit = 100
) {
    const { rowCount } = await db.query(`
        INSERT INTO public.event_cover_quality_jobs (
            evento_id,
            immagine_url,
            quality_version,
            priorita
        )
        SELECT
            e.id,
            e.immagine_url,
            $1,
            CASE
                WHEN e.data_inizio <= NOW() + INTERVAL '2 days'
                    THEN 100
                WHEN e.data_inizio <= NOW() + INTERVAL '7 days'
                    THEN 80
                WHEN e.data_inizio <= NOW() + INTERVAL '30 days'
                    THEN 60
                ELSE 30
            END
        FROM public.eventi e
        WHERE e.stato = 'approvato'
          AND COALESCE(e.data_fine,e.data_inizio) > NOW()
          AND NULLIF(TRIM(e.immagine_url), '') IS NOT NULL
          AND EXISTS (
              SELECT 1
              FROM public.event_image_assets a
              WHERE a.immagine_url = e.immagine_url
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.event_cover_quality_jobs j
              WHERE j.evento_id = e.id
                AND j.immagine_url = e.immagine_url
                AND j.quality_version = $1
          )
        ORDER BY e.data_inizio ASC, e.id ASC
        LIMIT $2
        ON CONFLICT (
            evento_id,
            immagine_url,
            quality_version
        )
        DO NOTHING
    `, [COVER_QUALITY_VERSION, limit]);

    return rowCount;
}

export async function claimCoverQualityJob(
    db = pool
) {
    const { rows } = await db.query(`
        WITH selected AS (
            SELECT id
            FROM public.event_cover_quality_jobs
            WHERE stato = 'pending'
              AND next_attempt_at <= NOW()
              AND tentativi < 3
              AND quality_version = $1
            ORDER BY priorita DESC, id ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        UPDATE public.event_cover_quality_jobs j
        SET
            stato = 'running',
            tentativi = tentativi + 1,
            started_at = NOW(),
            updated_at = NOW()
        FROM selected
        WHERE j.id = selected.id
        RETURNING j.*
    `, [COVER_QUALITY_VERSION]);

    return rows[0] || null;
}

export async function finishCoverQualityJob(
    jobId,
    status = 'completed',
    db = pool
) {
    if (!['completed', 'skipped'].includes(status)) {
        throw new Error('Stato finale non valido');
    }

    await db.query(`
        UPDATE public.event_cover_quality_jobs
        SET
            stato = $2,
            errore = NULL,
            completed_at = NOW(),
            updated_at = NOW()
        WHERE id = $1
          AND stato = 'running'
    `, [jobId, status]);
}

export async function failCoverQualityJob(
    jobId,
    error,
    db = pool
) {
    await db.query(`
        UPDATE public.event_cover_quality_jobs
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
    `, [
        jobId,
        String(error?.message || error).slice(0, 1000)
    ]);
}

export async function reserveCoverQualityAIRequest(
    db = pool
) {
    const limit = Number(
        process.env.EVENT_COVER_QUALITY_AI_DAILY_LIMIT
        ?? 100
    );

    if (!Number.isSafeInteger(limit) || limit <= 0) {
        return false;
    }

    const { rowCount } = await db.query(`
        INSERT INTO public.event_cover_quality_ai_usage (
            giorno,
            richieste,
            updated_at
        )
        VALUES (
            (NOW() AT TIME ZONE 'UTC')::date,
            1,
            NOW()
        )
        ON CONFLICT (giorno)
        DO UPDATE SET
            richieste =
                event_cover_quality_ai_usage.richieste + 1,
            updated_at = NOW()
        WHERE event_cover_quality_ai_usage.richieste < $1
        RETURNING richieste
    `, [limit]);

    return rowCount === 1;
}

export async function requeuePartialCoverQualityJobs(
    db = pool
) {
    if (
        process.env.EVENT_COVER_QUALITY_AI_ENABLED
            !== 'true'
    ) {
        return 0;
    }

    const { rowCount } = await db.query(`
        UPDATE public.event_cover_quality_jobs j
        SET
            stato = 'pending',
            tentativi = 0,
            errore = NULL,
            started_at = NULL,
            completed_at = NULL,
            next_attempt_at = NOW(),
            updated_at = NOW()
        FROM public.event_cover_quality_results r,
             public.eventi e
        WHERE j.evento_id = r.evento_id
          AND j.immagine_url = r.immagine_url
          AND j.quality_version = r.quality_version
          AND j.quality_version = $1
          AND j.stato = 'completed'
          AND r.coverage < 100
          AND COALESCE(
                r.quality_metrics->>'aiCompleted',
                'false'
            ) <> 'true'
          AND r.aesthetic_score IS NULL
          AND e.id = j.evento_id
          AND e.immagine_url = j.immagine_url
          AND e.stato = 'approvato'
          AND COALESCE(e.data_fine,e.data_inizio) > NOW()
          AND EXISTS (
              SELECT 1
              FROM public.event_image_candidates c
              JOIN public.event_image_assets a
                ON a.id = c.asset_id
              JOIN public.event_image_sources s
                ON s.id = c.source_id
              WHERE c.evento_id = e.id
                AND a.immagine_url = e.immagine_url
                AND c.stato = 'published'
                AND c.diritti_verificati = TRUE
                AND s.download_abilitato = TRUE
                AND s.analisi_qualita_abilitata = TRUE
                AND s.analisi_ai_abilitata = TRUE
                AND s.verificato_il IS NOT NULL
                AND NULLIF(TRIM(s.licenza),'') IS NOT NULL
                AND NULLIF(
                    TRIM(s.condizioni_utilizzo),''
                ) IS NOT NULL
          )
    `, [COVER_QUALITY_VERSION]);

    return rowCount;
}
