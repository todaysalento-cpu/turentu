import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRoutedPage } from '../services/eventi/event-dynamic-render.service.js';
test('routed browser loads script and JSON via transport and blocks POST', async () => {
    const origin = 'https://example.com';
    const seen = [];
    const network = { async read(url, {method}) {
        seen.push([url, method]);
        const fixtures = {
            [origin+'/']: ['text/html', '<div id="event"></div><script src="/app.js"></script>'],
            [origin+'/app.js']: ['application/javascript', "fetch('/events').then(r=>r.json()).then(x=>document.querySelector('#event').textContent=x.title);fetch('/blocked',{method:'POST'}).catch(()=>{});"],
            [origin+'/events']: ['application/json', '{"title":"Evento dinamico"}']
        };
        if (!fixtures[url]) throw new Error('NOT_ALLOWED');
        const [contentType, body] = fixtures[url];
        return {url,status:200,contentType,body:Buffer.from(body)};
    }};
    const html = await renderRoutedPage(origin+'/', {network});
    assert.match(html, /<div id="event">Evento dinamico<\/div>/);
    assert.ok(seen.some(([url])=>url.endsWith('/events')));
    assert.ok(seen.every(([url,method])=>method==='GET' && !url.endsWith('/blocked')));
});
test('routed browser requires transport', async () => {
    await assert.rejects(renderRoutedPage('https://example.com/'), /NETWORK_REQUIRED/);
});
