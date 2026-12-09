import { pool } from '../../db/db.js';
import { COVER_QUALITY_VERSION } from '../eventi/event-cover-quality.service.js';
export async function generateSocialDrafts({db=pool,apply=false,limit=20}={}) {
  limit=Math.max(1,Math.min(100,Number.isInteger(limit)?limit:20));
  const client=await db.connect();
  try {
    await client.query('BEGIN');
    if (!(await client.query('SELECT pg_try_advisory_xact_lock(274051) AS locked')).rows[0].locked) { await client.query('ROLLBACK'); return {busy:true}; }
    const {rows}=await client.query(`WITH candidates AS (
      SELECT e.id,e.titolo,e.citta,e.luogo_nome,e.data_inizio,e.immagine_url,
      q.quality_score,q.provisional_score,q.technical_score,q.quality_status,q.coverage,
      COALESCE(q.quality_score,q.provisional_score,q.technical_score) AS effective_cover_score,
      CASE WHEN q.quality_score IS NOT NULL THEN 'quality_score'
           WHEN q.provisional_score IS NOT NULL THEN 'provisional_score'
           WHEN q.technical_score IS NOT NULL THEN 'technical_score'
           ELSE 'unavailable' END AS cover_score_source,
      r.name AS kind,
      (e.data_inizio AT TIME ZONE 'Europe/Rome')::date-(now() AT TIME ZONE 'Europe/Rome')::date AS days,
      r.config
      FROM public.eventi e CROSS JOIN public.social_rules r
      LEFT JOIN LATERAL (
        SELECT quality_score,provisional_score,technical_score,quality_status,coverage
        FROM public.event_cover_quality_results
        WHERE evento_id=e.id AND immagine_url=e.immagine_url AND quality_version=$1
        ORDER BY analyzed_at DESC LIMIT 1
      ) q ON true
      WHERE e.stato='approvato' AND e.data_inizio>now() AND e.data_inizio<now()+interval '90 days' AND r.enabled AND r.name IN ('event_new','event_today','event_tomorrow','event_reminder')
      AND nullif(trim(e.titolo),'') IS NOT NULL AND nullif(trim(e.citta),'') IS NOT NULL AND nullif(trim(e.luogo_nome),'') IS NOT NULL
    ), eligible AS (SELECT *, id::text||':'||kind||CASE WHEN kind='event_reminder' THEN ':'||days::text ELSE '' END AS ref,
      round(coalesce(effective_cover_score,0)*0.25 + greatest(0,25-days))::int AS score FROM candidates WHERE
      (kind='event_new' AND days BETWEEN 0 AND 30) OR (kind='event_today' AND days=0) OR (kind='event_tomorrow' AND days=1) OR (kind='event_reminder' AND days IN (15,7,2)))
      SELECT * FROM eligible e WHERE NOT EXISTS (SELECT 1 FROM public.social_posts p WHERE p.source_type='event' AND p.source_ref=e.ref) ORDER BY score DESC,data_inizio,id,kind LIMIT $2`,[COVER_QUALITY_VERSION,limit]);
    const drafts=rows.map(e=>({event_id:e.id,source_ref:e.ref,editorial_kind:e.kind,priority_score:e.score,expires_at:e.data_inizio,body:`${e.titolo} — ${e.citta}\n${e.luogo_nome} · ${new Intl.DateTimeFormat('it-IT',{dateStyle:'long',timeStyle:'short',timeZone:'Europe/Rome'}).format(new Date(e.data_inizio))}\nScopri gli eventi su Turentu.`,target_url:'https://www.turentu.com/eventi-salento/',metadata:{
      candidate_cover:e.immagine_url,
      cover_quality:e.effective_cover_score,
      cover_score_source:e.cover_score_source,
      cover_quality_status:e.quality_status,
      cover_coverage:e.coverage,
      image_rights:'unverified'
    }}));
    let inserted=0;
    if(apply) for(const d of drafts) inserted+=(await client.query(`INSERT INTO public.social_posts(source_type,source_ref,event_id,editorial_kind,priority_score,expires_at,body,target_url,metadata) VALUES('event',$1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(source_type,source_ref) DO NOTHING`,[d.source_ref,d.event_id,d.editorial_kind,d.priority_score,d.expires_at,d.body,d.target_url,JSON.stringify(d.metadata)])).rowCount;
    await client.query('COMMIT'); return {apply,inserted,drafts};
  } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally {client.release();}
}
