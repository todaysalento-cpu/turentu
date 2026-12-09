import { createDynamicNetwork } from './event-dynamic-network.service.js';
import { validateApiUrl } from './event-api-url-validation.service.js';

export function createApiTransport({ domain, network, allowCursor = false } = {}) {
    if (typeof domain !== 'string' || !domain || domain !== domain.toLowerCase()) {
        throw new Error('API_DOMAIN_INVALID');
    }
    const allowedHosts = [domain];
    const reader = network ?? createDynamicNetwork({
    domains: allowedHosts,
    allowRedirects: false
});
    return async function fetchJson(value) {
        validateApiUrl(value, { allowedHosts, allowCursor });
        let response;
        try {
            response = await reader.read(value, { method: 'GET' });
        } catch (error) {
            if (error.code === 'HTTP_RATE_LIMIT') return { status: 429, body: null };
            throw error;
        }
        if (response.status === 429) return { status: 429, body: null };
        if (response.status !== 200) return { status: response.status, body: null };
        if (response.url) {
            validateApiUrl(response.url, { allowedHosts, allowCursor });
            const requested = new URL(value);
            const received = new URL(response.url);
            requested.searchParams.sort();
            received.searchParams.sort();
            if (requested.href !== received.href) throw new Error('API_REDIRECT_CHANGED_REQUEST');
        }
        if (!/^application\/(json|[\w.+-]+\+json)(;|$)/i.test(response.contentType ?? '')) {
            throw new Error('API_JSON_TYPE_REQUIRED');
        }
        if (!Buffer.isBuffer(response.body) || response.body.length > 2097152) {
            throw new Error('API_BODY_INVALID');
        }
        const body = JSON.parse(response.body.toString('utf8'));
        if (!body || typeof body !== 'object') throw new Error('API_JSON_INVALID');
        return { status: 200, body };
    };
}
