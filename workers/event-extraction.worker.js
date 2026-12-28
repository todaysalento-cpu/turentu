import {recordDuplicate} from '../services/eventi/event-duplicate-review.service.js';
import { registerDiscoveredApiProfiles } from '../services/eventi/event-api-profile-registration.service.js';
import { pool } from '../db/db.js';
import { extractEventSource } from '../services/eventi/event-extraction-orchestrator.service.js';
import { createDynamicAutoEnqueue } from '../services/eventi/event-dynamic-auto-enqueue.service.js';
import { preparaEventoDiscovery } from '../services/eventi/sources/event-discovery-import.js';
import { importaEventiFonte } from '../services/eventi/event-tacco-di-bacco-import.service.js';

const LOCK_ID = 274050;
const bounded = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
};
let timer, running = false;

export async function runEventExtractionCycle({ db = pool, env = process.env,
    extract = extractEventSource, importer = importaEventiFonte } = {}) {
    if (env.EVENT_EXTRACTION_WORKER_ENABLED !== 'true' || running) return;
    running = true;
    let client, locked = false, releaseError, source;
    const progressive = env.EVENT_EXTRACTION_PROGRESSIVE_ENABLED === 'true';
    let interval = bounded(env.EVENT_EXTRACTION_SOURCE_INTERVAL_MS,21600000,300000,604800000);
    const maxEvents = bounded(env.EVENT_EXTRACTION_MAX_EVENTS,100,1,100);
    async function finish(status, delay, result, failed = false) {
        await client.query(`UPDATE public.event_extraction_schedule SET
            status=CASE WHEN enabled THEN $2 ELSE 'disabled' END, next_run_at=NOW()+$3::bigint*INTERVAL '1 millisecond',
            last_completed_at=NOW(), updated_at=NOW(), last_result=$4::jsonb,
            recent_runs=jsonb_build_array(jsonb_build_object('at',NOW(),'status',$2::text,'result',$4::jsonb - 'specificDiagnostics')) ||
                CASE WHEN jsonb_array_length(recent_runs)>=20 THEN recent_runs - 19 ELSE recent_runs END,
            consecutive_failures=CASE WHEN $5 THEN LEAST(consecutive_failures+1,1000) ELSE 0 END,
            last_success_at=CASE WHEN $2='completed' THEN NOW() ELSE last_success_at END,
            total_imported=total_imported+$6
            WHERE source_id=$1`, [source.id,status,delay,JSON.stringify(result),failed,result.imported??0]);
    }
    try {
        client = await db.connect();
        locked = (await client.query('SELECT pg_try_advisory_lock($1) AS locked',[LOCK_ID])).rows[0]?.locked === true;
        if (!locked) return;
        // A running row can be recovered only while holding the global worker lock.
        await client.query(`UPDATE public.event_extraction_schedule SET status=CASE WHEN enabled THEN 'error' ELSE 'disabled' END,
            next_run_at=NOW(),updated_at=NOW() WHERE status='running'`);
        source = (await client.query(`SELECT s.id,s.dominio,s.pagine_anteprima_eventi,q.consecutive_failures,q.frequency_hours
            FROM public.event_extraction_schedule q JOIN public.event_image_sources s ON s.id=q.source_id
            WHERE q.enabled IS TRUE AND s.estrazione_eventi_abilitata IS TRUE AND q.next_run_at<=NOW()
            AND cardinality(s.pagine_anteprima_eventi)>0 ORDER BY q.next_run_at,s.id LIMIT 1`)).rows[0];
        if (!source) return;
        if(source.frequency_hours) interval=source.frequency_hours*3600000;
        await client.query(`UPDATE public.event_extraction_schedule SET status='running',
            last_started_at=NOW(),total_runs=total_runs+1,updated_at=NOW() WHERE source_id=$1`,[source.id]);
        let saved = progressive ? (await client.query('SELECT * FROM public.event_extraction_queue WHERE source_id=$1',[source.id])).rows[0] : null;
        if (saved && (saved.domain !== source.dominio || JSON.stringify(saved.pages) !== JSON.stringify(source.pagine_anteprima_eventi))) {
            await client.query('DELETE FROM public.event_extraction_queue WHERE source_id=$1',[source.id]); saved=null;
        }
        const result = saved?.payload ?? await extract(db,source.dominio,source.pagine_anteprima_eventi,{
            useSpecific: true,
            dynamicEnqueue: env.EVENT_DYNAMIC_RENDER_ENABLED==='true' ? createDynamicAutoEnqueue({env}) : null
        });
        const state = result.stato_estrazione ?? result.state ?? result.status;
        if (state !== 'NOT_AUTHORIZED') await registerDiscoveredApiProfiles(db, source.dominio, result.apiCandidates, {
  permission: 'estrazione_eventi_abilitata'
});
        if (state==='NOT_AUTHORIZED') { await finish('error',interval,{reason:state},true); return; }
        if (state==='RATE_LIMITED' || result.apiExecution?.some(x=>x.status==='RATE_LIMITED')) {
            await finish('rate_limited',interval,{reason:'RATE_LIMITED'}); return;
        }
        if (state==='BUSY') { await finish('partial',300000,{reason:state}); return; }
        const partial = state==='PARTIAL' || (state && !['COMPLETED','EVENTI_TROVATI'].includes(state)) || result.pagine?.some(p=>p.leggibile===false || (p.dinamica && p.rendering?.stato!=='COMPLETED') || (p.rendering && p.rendering.stato!=='COMPLETED'));
        const all = result.schede??[];
        const offset = saved?.cursor_pos ?? 0;
        const end = Math.min(offset+maxEvents,all.length);
        const eventLimitReached = all.length > end;
        const candidates = new Map();
        let review=0, started=0;
        const missing={comune:0,sede:0,orario:0};
        const reviewItems = [...(result.specificReview??[])].slice(0,100);
        for (const event of all.slice(offset,end)) {
            const { candidato, mancanti } = preparaEventoDiscovery(event);
            if (!candidato) {
                if(mancanti.some(x=>x.endsWith('iniziato'))) started++;
                else for(const key of Object.keys(missing)) if(mancanti.includes(key)) missing[key]++;
                review++; if(event.specificRef && !mancanti.includes('evento già iniziato')) reviewItems.push({ref:event.specificRef,titolo:event.titolo,url:event.url,comune:event.comune,sede:event.sede,data:event.data,motivo:mancanti.join(', ')}); continue; }
            candidates.set(candidato.ref,{...candidato,esito:'CANDIDATO',
                imageCandidates:event.imageCandidates,fonte_estrazione:event.fonti_estrazione?.includes('API')?'API':event.fonte_estrazione});
        }
        const authorized = (await client.query(`SELECT 1 FROM public.event_image_sources s
            JOIN public.event_extraction_schedule q ON q.source_id=s.id
            WHERE s.id=$1 AND s.dominio=$2 AND s.estrazione_eventi_abilitata IS TRUE AND q.enabled IS TRUE`,[source.id,source.dominio])).rowCount;
        if (!authorized) { await finish('error',interval,{reason:'AUTHORIZATION_CHANGED'},true); return; }
        if (progressive && !saved && eventLimitReached) {
            const inserted=await client.query(`INSERT INTO public.event_extraction_queue(source_id,domain,pages,payload) SELECT s.id,s.dominio,s.pagine_anteprima_eventi,$4::jsonb FROM public.event_image_sources s JOIN public.event_extraction_schedule q ON q.source_id=s.id WHERE s.id=$1 AND s.dominio=$2 AND s.pagine_anteprima_eventi=$3::text[] AND s.estrazione_eventi_abilitata IS TRUE AND q.enabled`,[source.id,source.dominio,source.pagine_anteprima_eventi,JSON.stringify({...result,schede:all})]);
            if (!inserted.rowCount) throw Error('AUTHORIZATION_CHANGED');
        }
        const apply = env.EVENT_EXTRACTION_AUTO_IMPORT_ENABLED==='true';
        if (env.EVENT_EXTRACTION_REVIEW_PERSIST_ENABLED==='true' && reviewItems.length) {
            for (const item of reviewItems.slice(0,200)) {
                if (!item.ref || !item.url) continue;
                await client.query(`INSERT INTO public.event_extraction_review(source_id,external_ref,payload) SELECT s.id,$2,$3::jsonb FROM public.event_image_sources s JOIN public.event_extraction_schedule q ON q.source_id=s.id WHERE s.id=$1 AND s.estrazione_eventi_abilitata IS TRUE AND q.enabled AND s.pagine_anteprima_eventi=$4::text[] ON CONFLICT(source_id,external_ref) DO UPDATE SET payload=EXCLUDED.payload,last_seen_at=NOW()`,[source.id,item.ref,JSON.stringify(item),source.pagine_anteprima_eventi]);
            }
        }
        const authorize = async tx => {
            const guard = await tx.query(`SELECT s.id FROM public.event_image_sources s JOIN public.event_extraction_schedule q ON q.source_id=s.id WHERE s.id=$1 AND s.dominio=$2 AND s.estrazione_eventi_abilitata IS TRUE AND q.enabled AND s.pagine_anteprima_eventi=$3::text[] FOR SHARE OF s,q`,[source.id,source.dominio,source.pagine_anteprima_eventi]);
            if (!guard.rowCount) throw Error('AUTHORIZATION_CHANGED');
            const profiles=result.apiAuthorization??[];
            if ([...candidates.values()].some(e=>e.fonte_estrazione==='API') && !profiles.length) throw Error('API_PROVENANCE_MISSING');
            for (const p of profiles) {
                const check=await tx.query(`SELECT id FROM public.event_api_profiles WHERE id=$1 AND source_id=$2 AND status='approved' AND config_hash=$3 AND revision=$4 AND config_hash=approved_config_hash AND config_hash=verified_config_hash AND approved_at IS NOT NULL AND verified_at IS NOT NULL FOR SHARE`,[p.id,source.id,p.config_hash,p.revision]);
                if (!check.rowCount) throw Error('API_AUTHORIZATION_CHANGED');
            }
        };
        const summary = apply && candidates.size ? await importer(client,{candidati:[...candidates.values()]},'web-discovery',{applica:true,authorize,
            onDuplicate:(tx,c,ref)=>recordDuplicate(tx,source,result,c,ref)}) : null;
        const partialReason = eventLimitReached ? (progressive?'QUEUE_PENDING':'EVENT_LIMIT') : partial ? 'INCOMPLETE' : null;
        const totals={...(saved?.review_totals??{from:offset+1})};
        for(const [key,value] of Object.entries({eligible:candidates.size,imported:summary?.inseriti,possible:summary?.possibili_duplicati,already:summary?.gia_importati,updated:summary?.categorie_aggiornate,review}))
            totals[key]=(totals[key]??0)+(value??0);
        if (progressive) await client.query('BEGIN');
        try {
        if (progressive && eventLimitReached) await client.query('UPDATE public.event_extraction_queue SET cursor_pos=$2,review_totals=$3::jsonb WHERE source_id=$1',[source.id,end,JSON.stringify(totals)]);
        else if (progressive && saved) await client.query('DELETE FROM public.event_extraction_queue WHERE source_id=$1',[source.id]);
        await finish(partialReason?'partial':'completed',partialReason?300000:interval,{
            totals,batch:{first:all.length?offset+1:0,last:end,remaining:all.length-end,
                repeated:end-offset-review-candidates.size,started,incomplete:review-started,missing,
                updated:summary?.categorie_aggiornate??0,already:summary?.gia_importati??0,possible:summary?.possibili_duplicati??0,
                late:summary?.gia_iniziati??0,unreadable:(result.pagine??[]).filter(p=>p.leggibile===false).length},
            reason:partialReason,found:(result.schede??[]).length,eligible:candidates.size,review,imported:summary?.inseriti??0,
            progress:progressive?{processed:end,total:all.length,remaining:all.length-end}:undefined,
            specificDiagnostics:result.specificDiagnostics??null,dryRun:!apply,coverErrors:summary?.copertine_api?.errori??0
        });
        if (progressive) await client.query('COMMIT');
        } catch(e) { if (progressive) await client.query('ROLLBACK'); throw e; }
    } catch (error) {
        console.error('[EVENT EXTRACTION]',error.code??'ERROR');
        if (client && locked && source) {
            try { await finish('error',Math.min(interval,300000*2**Math.min(source.consecutive_failures??0,8)),{reason:'EXTRACTION_ERROR'},true); }
            catch (e) { releaseError=e; }
        }
    } finally {
        if (client) {
            if (locked) try { await client.query('SELECT pg_advisory_unlock($1)',[LOCK_ID]); } catch(e) { releaseError=e; }
            client.release(releaseError);
        }
        running=false;
    }
}

export function startEventExtractionWorker() {
    if (timer || process.env.EVENT_EXTRACTION_WORKER_ENABLED!=='true') return;
    timer=setInterval(()=>void runEventExtractionCycle(),bounded(process.env.EVENT_EXTRACTION_INTERVAL_MS,300000,60000,3600000));
    timer.unref();
    void runEventExtractionCycle();
}
export function stopEventExtractionWorker() {
    if (timer) clearInterval(timer);
    timer=undefined;
}

