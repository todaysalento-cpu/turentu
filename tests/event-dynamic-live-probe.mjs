import { createDynamicNetwork } from '../services/eventi/event-dynamic-network.service.js';
import { renderRoutedPage } from '../services/eventi/event-dynamic-render.service.js';
import { createHash } from 'node:crypto';
const url = new URL(process.argv[2]);
if (process.env.EVENT_RENDER_LIVE_PROBE !== 'true') throw new Error('LIVE_PROBE_NOT_ENABLED');
const domains = new Set([url.hostname]);
const transport = createDynamicNetwork({domains});
const requests = [];
const network = {async read(value, options) {
    const entry = {host:new URL(value).hostname, path:new URL(value).pathname};
    requests.push(entry);
    try { const r = await transport.read(value,options); entry.bytes=r.body.length; entry.status=r.status; return r; }
    catch(e) { entry.error=e.message; throw e; }
}};
try {
    const html = await renderRoutedPage(url.href,{network});
    console.log(JSON.stringify({url:url.href,htmlBytes:Buffer.byteLength(html),sha256:createHash('sha256').update(html).digest('hex'),requests},null,2));
} catch(e) { console.error(JSON.stringify({error:e.message,requests},null,2)); process.exitCode=1; }
