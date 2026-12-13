import { createApiTransport } from './event-api-transport.service.js';
import { extractApiPages } from './event-api-pagination.service.js';
import { recordApiProfileResult } from './event-api-profile-store.service.js';
import { validateApiUrl } from './event-api-url-validation.service.js';

// Execute one approved profile; no automatic import or approval.
export async function executeApprovedApiProfile(db, id, {
    transportFactory = createApiTransport,
    extract = extractApiPages,
    record = recordApiProfileResult
} = {}) {
    const { rows: [p] } = await db.query(`SELECT p.*, s.dominio AS source_domain
        FROM public.event_api_profiles p
        JOIN public.event_image_sources s ON s.id = p.source_id
        WHERE p.id = $1 AND p.status = 'approved'
        AND s.estrazione_eventi_abilitata IS TRUE
        AND p.config_hash = p.approved_config_hash
        AND p.config_hash = p.verified_config_hash
        AND p.verified_at IS NOT NULL AND p.approved_at IS NOT NULL`, [id]);
    if (!p) return { status: 'NOT_AUTHORIZED', events: [], fallback: true };
    const guard = { expectedConfigHash: p.config_hash, expectedRevision: p.revision };
    const empty = status => ({ status, events: [], fallback: true });
    let result;
    try {
        const url = new URL(p.endpoint_url);
        for (const [key, value] of Object.entries(p.query_params)) url.searchParams.set(key, String(value));
        validateApiUrl(url.href, { allowedHosts: [p.source_domain], allowCursor: false });
        const transport = transportFactory({ domain: p.source_domain, allowCursor: p.pagination_config.mode === 'cursor' });
        const fetchJson = async value => {
            const { rows } = await db.query(`SELECT 1 FROM public.event_api_profiles p
                JOIN public.event_image_sources s ON s.id = p.source_id
                WHERE p.id = $1 AND p.status = 'approved' AND p.config_hash = $2
                AND p.revision = $3 AND p.approved_config_hash = p.config_hash
                AND p.verified_config_hash = p.config_hash
                AND s.estrazione_eventi_abilitata IS TRUE AND s.dominio = $4`,
                [id, p.config_hash, p.revision, p.source_domain]);
            if (!rows.length) throw new Error('API_AUTHORIZATION_CHANGED');
            return transport(value);
        };
        result = await extract({ url: url.href, fetchJson, fieldMapping: p.field_mapping,
            imageMapping: p.image_mapping, paginationConfig: p.pagination_config,
            maxPages: 10, maxRecords: 500, maxDetails: 0 });
    } catch (error) {
        const code = error.code || error.message;
        if (code === 'API_AUTHORIZATION_CHANGED') return empty('NOT_AUTHORIZED');
        // Unknown transport/database errors are not evidence of a broken profile.
        return empty('EXECUTION_ERROR');
    }
    const warnings = result.warnings ?? [];
    if (warnings.includes('RATE_LIMIT')) {
        await record(db, id, 'rate_limited', guard);
        return empty('RATE_LIMITED');
    }
    if (!result.complete || (p.pagination_config.mode === 'single' && result.total !== result.events.length)) {
        if (warnings.some(w => ['PAGE_LIMIT', 'RECORD_LIMIT'].includes(w))) return empty('BUDGET_LIMIT');
        if (warnings.some(w => ['INVALID_RECORD', 'MISSING_ID', 'DUPLICATE_RECORD', 'NO_EVENT_ARRAY', 'PAGE_MISMATCH', 'PAGINATION_CONFLICT'].includes(w))) {
            await record(db, id, 'failure', guard);
        }
        return empty('INCOMPLETE');
    }
    const updated = await record(db, id, 'success', guard);
    if (!updated) return empty('NOT_AUTHORIZED');
    return { status: 'COMPLETED', events: result.events, fallback: false, pages: result.pages, total: result.total };
}
