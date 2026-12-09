import { createApiCapture } from './event-api-capture.service.js';
import { createEventImageNetwork } from './event-image-network.service.js';

// First-stage renderer: no browser network access is intended. External scripts
// and APIs are deliberately unsupported until an isolated transport is available.
export async function renderDynamicHtml(html, { chromium, timeout = 25000 } = {}) {
    if (typeof html !== 'string' || Buffer.byteLength(html) > 2097152) throw new Error('HTML_LIMIT');
    const engine = chromium ?? (await import('playwright')).chromium;
    const browser = await engine.launch({ headless: true, timeout });
    let timer;
    try {
        return await Promise.race([ (async () => {
            const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, offline: true });
            await context.route('**/*', route => route.abort());
            await context.routeWebSocket('**/*', ws => ws.close());
            const page = await context.newPage();
            await page.setContent(html, { waitUntil: 'domcontentloaded', timeout });
            await page.waitForTimeout(1000);
            const result = await page.content();
            if (Buffer.byteLength(result) > 2097152) throw new Error('HTML_LIMIT');
            return result;
        })(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('RENDER_TIMEOUT')), timeout); }) ]);
    } finally {
        clearTimeout(timer);
        await browser.close();
    }
}

// Only explicit operator-approved domains; never derive authorization from a job.
export async function fetchDynamicSource(value, domains) {
    const url = new URL(value);
    if (!domains.has(url.hostname)) throw new Error('DOMAIN_NOT_APPROVED');
    return createEventImageNetwork({ domains }).readPage(url.href);
}

// Experimental routed mode. Keep disabled until browser egress isolation is tested.
export async function renderRoutedPage(url, { network, chromium, timeout = 25000, apiCaptureHosts = null } = {}) {
    if (!network || typeof network.read !== 'function') throw new Error('NETWORK_REQUIRED');
    const capture = apiCaptureHosts === null ? null : createApiCapture(apiCaptureHosts);
    const engine = chromium ?? (await import('playwright')).chromium;
    const browser = await engine.launch({ headless: true, timeout, args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'], proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' } });
    let timer;
    try {
        return await Promise.race([(async () => {
            const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
            await context.routeWebSocket('**/*', ws => ws.close());
            await context.route('**/*', async route => {
                try {
                    const req = route.request();
                    if (req.method() !== 'GET' || !['document','script','stylesheet','fetch','xhr'].includes(req.resourceType())) return await route.abort();
                    const response = await network.read(req.url(), { method: req.method() });
                    // Redirects are resolved by the transport; reject changed URLs here to preserve origin semantics.
                    if (response.url !== req.url() || response.status !== 200) return await route.abort();
                    capture?.observe(req, response);
                    await route.fulfill({ status: 200, contentType: response.contentType, body: response.body });
                } catch { await route.abort().catch(() => {}); }
            });
            const page = await context.newPage();
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
            await page.waitForTimeout(1000);
            const html = await page.content();
            if (Buffer.byteLength(html) > 2097152) throw new Error('HTML_LIMIT');
            return capture ? { html, apiCandidates: capture.results() } : html;
        })(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('RENDER_TIMEOUT')), timeout); })]);
    } finally { clearTimeout(timer); await browser.close(); }
}
