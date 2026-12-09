import { pool } from '../../db/db.js';
import { COVER_QUALITY_VERSION } from '../eventi/event-cover-quality.service.js';
import { generateSocialCreative } from './social-creative.service.js';

function templateForCategory(category = '') {
  const value = String(category).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/musica|concert|music/.test(value)) return 'event-music';
  if (/teatro|theatre|spettacol|scena|prosa/.test(value)) return 'event-theatre';
  if (/sport|calcio|basket|pallav/.test(value)) return 'event-sport';
  if (/food|sagra|enogastr|gastronom|cibo/.test(value)) return 'event-food';
  if (/festival|rassegna/.test(value)) return 'event-festival';
  return 'event-general';
}

function editorialBody(event) {
  const date = new Intl.DateTimeFormat('it-IT', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'Europe/Rome',
  }).format(new Date(event.data_inizio));
  return `${event.titolo} — ${event.citta}\n${event.luogo_nome} · ${date}\nScopri gli eventi su Turentu.`;
}

export async function generatePendingCreatives(db, limit, postId = null) {
  const { rows } = await db.query(
    `SELECT p.id AS post_id, p.event_id, e.categoria
     FROM public.social_posts p
     JOIN public.eventi e ON e.id = p.event_id
     WHERE p.source_type = 'event'
       AND p.status = 'draft'
       AND p.event_id IS NOT NULL
       AND e.stato = 'approvato'
       AND e.data_inizio > now()
       AND p.metadata->>'creative_asset_id' IS NULL
       AND ($2::bigint IS NULL OR p.id = $2::bigint)
     ORDER BY p.priority_score DESC NULLS LAST, p.created_at, p.id
     LIMIT $1`,
    [limit, postId]
  );

  const results = [];
  for (const post of rows) {
    const templateKey = templateForCategory(post.categoria);
    try {
      const asset = await generateSocialCreative({
        eventId: post.event_id,
        postId: post.post_id,
        format: 'portrait',
        templateKey,
        db,
      });
      await db.query(
        `UPDATE public.social_posts
 SET image_url = $3,
     metadata = (COALESCE(metadata, '{}'::jsonb) - 'creative_error' - 'creative_attempted_at') || $2::jsonb
 WHERE id = $1`,
        [post.post_id, JSON.stringify({
  creative_asset_id: asset.id,
  creative_image_url: asset.image_url,
  creative_template: templateKey,
  creative_format: 'portrait',
  creative_status: asset.status,
  creative_generated_at: new Date().toISOString(),
}), asset.image_url]
      );
      results.push({ post_id: post.post_id, asset_id: asset.id, reused: asset.reused });
    } catch (error) {
      await db.query(
        `UPDATE public.social_posts
         SET metadata = metadata || $2::jsonb
         WHERE id = $1`,
        [post.post_id, JSON.stringify({
          creative_error: String(error.message || 'Generazione grafica non riuscita').slice(0, 500),
          creative_attempted_at: new Date().toISOString(),
        })]
      ).catch(() => {});
      results.push({ post_id: post.post_id, error: error.message || 'CREATIVE_ERROR' });
    }
  }
  return results;
}

export async function generateSocialDrafts({
  db = pool,
  apply = false,
  limit = 20,
  creativeLimit = 5,
} = {}) {
  limit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 20));
  creativeLimit = Math.max(0, Math.min(20, Number.isInteger(creativeLimit) ? creativeLimit : 5));

  const client = await db.connect();
  let drafts = [];
  let inserted = 0;
  try {
    await client.query('BEGIN');
    if (!(await client.query('SELECT pg_try_advisory_xact_lock(274051) AS locked')).rows[0].locked) {
      await client.query('ROLLBACK');
      return { busy: true };
    }

    const { rows } = await client.query(`WITH candidates AS (
      SELECT e.id,e.titolo,e.categoria,e.citta,e.luogo_nome,e.data_inizio,e.immagine_url,
        q.quality_score,q.provisional_score,q.technical_score,q.quality_status,q.coverage,
        COALESCE(q.quality_score,q.provisional_score,q.technical_score) AS effective_cover_score,
        CASE WHEN q.quality_score IS NOT NULL THEN 'quality_score'
             WHEN q.provisional_score IS NOT NULL THEN 'provisional_score'
             WHEN q.technical_score IS NOT NULL THEN 'technical_score'
             ELSE 'unavailable' END AS cover_score_source,
        r.name AS kind,
        (e.data_inizio AT TIME ZONE 'Europe/Rome')::date-(now() AT TIME ZONE 'Europe/Rome')::date AS days,
        r.config
      FROM public.eventi e
      CROSS JOIN public.social_rules r
      LEFT JOIN LATERAL (
        SELECT quality_score,provisional_score,technical_score,quality_status,coverage
        FROM public.event_cover_quality_results
        WHERE evento_id=e.id AND immagine_url=e.immagine_url AND quality_version=$1
        ORDER BY analyzed_at DESC LIMIT 1
      ) q ON true
      WHERE e.stato='approvato'
        AND e.data_inizio>now()
        AND e.data_inizio<now()+interval '90 days'
        AND r.enabled
        AND r.name IN ('event_new','event_today','event_tomorrow','event_reminder')
        AND nullif(trim(e.titolo),'') IS NOT NULL
        AND nullif(trim(e.citta),'') IS NOT NULL
        AND nullif(trim(e.luogo_nome),'') IS NOT NULL
    ), eligible AS (
      SELECT *,
        id::text||':'||kind||CASE WHEN kind='event_reminder' THEN ':'||days::text ELSE '' END AS ref,
        round(coalesce(effective_cover_score,0)*0.25 + greatest(0,25-days))::int AS score
      FROM candidates
      WHERE (kind='event_new' AND days BETWEEN 0 AND 30)
         OR (kind='event_today' AND days=0)
         OR (kind='event_tomorrow' AND days=1)
         OR (kind='event_reminder' AND days IN (15,7,2))
    )
    SELECT * FROM eligible e
    WHERE NOT EXISTS (
      SELECT 1 FROM public.social_posts p
      WHERE p.source_type='event' AND p.source_ref=e.ref
    )
    ORDER BY score DESC,data_inizio,id,kind
    LIMIT $2`, [COVER_QUALITY_VERSION, limit]);

    drafts = rows.map((event) => ({
      event_id: event.id,
      source_ref: event.ref,
      editorial_kind: event.kind,
      priority_score: event.score,
      expires_at: event.data_inizio,
      body: editorialBody(event),
      target_url: 'https://www.turentu.com/eventi-salento/',
      metadata: {
        candidate_cover: event.immagine_url,
        cover_quality: event.effective_cover_score,
        cover_score_source: event.cover_score_source,
        cover_quality_status: event.quality_status,
        cover_coverage: event.coverage,
        image_rights: 'unverified',
      },
    }));

    if (apply) {
      for (const draft of drafts) {
        const result = await client.query(
          `INSERT INTO public.social_posts
            (source_type,source_ref,event_id,editorial_kind,priority_score,expires_at,body,target_url,metadata)
           VALUES ('event',$1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (source_type,source_ref) DO NOTHING`,
          [
            draft.source_ref, draft.event_id, draft.editorial_kind,
            draft.priority_score, draft.expires_at, draft.body,
            draft.target_url, JSON.stringify(draft.metadata),
          ]
        );
        inserted += result.rowCount;
      }
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const creatives = apply && creativeLimit > 0
    ? await generatePendingCreatives(db, creativeLimit)
    : [];

  return { apply, inserted: apply ? inserted : 0, drafts, creatives };
}
