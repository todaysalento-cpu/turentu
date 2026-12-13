import {extractSpecific} from './event-specific-extraction.service.js';
import { executeApprovedApiProfile } from './event-api-execution.service.js';
import { adaptApiEvent } from './event-api-event-adapter.service.js';
import { estraiEventiFonteWeb } from './sources/event-source-discovery.js';

const active = new Map();
const MAX_ACTIVE = 2;
const norm = v => String(v ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
const empty = (status, diagnostics = []) => ({schede: [], pagine: [], apiCandidates: [], apiExecution: diagnostics, stato_estrazione: status});
function merge(events) {
    const result = new Map();
    for (const e of events) {
        const key = JSON.stringify([norm(e.titolo), norm(e.comune), norm(e.sede), e.data]);
        const previous = result.get(key);
        if (!previous) { result.set(key, e); continue; }
        result.set(key, {...previous,
            imageCandidates: [...new Set([...(previous.imageCandidates ?? []), ...(e.imageCandidates ?? [])])].slice(0,12),
            fonti_estrazione: [...new Set([...(previous.fonti_estrazione ?? [previous.fonte_estrazione ?? 'STATIC_HTML']), ...(e.fonti_estrazione ?? [e.fonte_estrazione ?? 'STATIC_HTML'])])]
        });
    }
    return [...result.values()];
}
export async function extractEventSource(db, domain, urls, options = {}) {
    const key = norm(domain);
    if (active.has(key)) return empty('BUSY');
    if (active.size >= MAX_ACTIVE) return empty('BUSY');
    active.set(key, true);
    try {
        return await run(db, domain, urls, options);
    } finally { active.delete(key); }
}
async function run(db, domain, urls, options) {
    const fallback = options.fallback ?? estraiEventiFonteWeb;
    const execute = options.execute ?? executeApprovedApiProfile;
    const diagnostics = [];
    const {rows} = await db.query(`SELECT p.id,p.endpoint_url,p.query_params,p.config_hash,p.revision
        FROM public.event_api_profiles p JOIN public.event_image_sources s ON s.id=p.source_id
        WHERE s.dominio=$1 AND s.estrazione_eventi_abilitata IS TRUE AND p.status='approved'
        AND p.config_hash=p.approved_config_hash AND p.config_hash=p.verified_config_hash
        AND p.approved_at IS NOT NULL AND p.verified_at IS NOT NULL ORDER BY p.id LIMIT 11`, [domain]);
    if (!rows.length && options.useSpecific === true) {
        try {
            const specific = await extractSpecific(db,domain,urls);
            if (specific) return specific;
        } catch (error) {
            diagnostics.push({status:'SPECIFIC_FAILED'});
            if (String(error.message).includes('429')) return empty('RATE_LIMITED',diagnostics);
            // Do not import generic results after a failed dedicated scan.
            return {...empty('PARTIAL',diagnostics),specificDiagnostics:{error:'SPECIFIC_FAILED'}};
        }
    }
    const groups = [];
    let incomplete = !rows.length || rows.length > 10;
    let rateLimited = false;
    for (const p of rows.length > 10 ? [] : rows) {
        try {
            const result = await execute(db,p.id);
            diagnostics.push({id:String(p.id),status:result.status});
            if (result.status === 'RATE_LIMITED') { rateLimited=true; break; }
            if (result.status === 'NOT_AUTHORIZED') return empty('NOT_AUTHORIZED',diagnostics);
            if (result.status !== 'COMPLETED') { incomplete=true; continue; }
            const url = new URL(p.endpoint_url);
            for (const [k,v] of Object.entries(p.query_params ?? {})) url.searchParams.set(k,String(v));
            const events=[];
            for (const event of result.events) {
                const adapted=adaptApiEvent(event,url.href,domain);
                if (adapted) events.push(adapted); else incomplete=true;
            }
            groups.push({profile:p,events});
        } catch { diagnostics.push({id:String(p.id),status:'EXECUTION_ERROR'}); incomplete=true; }
    }
    let web = empty('');
    if (incomplete && !rateLimited) {
        try { web=await fallback(domain,urls,{dynamicEnqueue:options.dynamicEnqueue ?? null,includeApiCandidates:true}); }
        catch (error) { if (!groups.length) throw error; diagnostics.push({status:'HTML_FALLBACK_ERROR'}); }
    }
    const valid=[];
    for (const {profile:p,events} of groups) {
        const {rows:authorized}=await db.query(`SELECT p.id FROM public.event_api_profiles p JOIN public.event_image_sources s ON s.id=p.source_id
            WHERE p.id=$1 AND s.dominio=$2 AND s.estrazione_eventi_abilitata IS TRUE AND p.status='approved'
            AND p.config_hash=$3 AND p.revision=$4 AND p.config_hash=p.approved_config_hash AND p.config_hash=p.verified_config_hash
            AND p.approved_at IS NOT NULL AND p.verified_at IS NOT NULL`,[p.id,domain,p.config_hash,p.revision]);
        if (!authorized.length) return empty('NOT_AUTHORIZED',diagnostics);
        valid.push(...events);
    }
    return {...web,schede:merge([...valid,...(web.schede ?? [])]),apiExecution:diagnostics, apiAuthorization:groups.map(({profile:p})=>({id:String(p.id),config_hash:p.config_hash,revision:p.revision})),
        stato_estrazione:rateLimited?'RATE_LIMITED':incomplete&&groups.length?'PARTIAL':web.stato_estrazione || undefined};
}
