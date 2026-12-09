import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { renderRoutedPage } from '../services/eventi/event-dynamic-render.service.js';
import { validateDynamicAddresses, validateDynamicUrl } from '../services/eventi/event-dynamic-network.service.js';

test('additional reserved IPv4 and redirect target policies', () => {
    for (const ip of ['0.0.0.0','100.64.0.1','169.254.1.1','172.16.0.1','192.0.2.1','198.18.0.1','224.0.0.1','255.255.255.255']) {
        assert.throws(() => validateDynamicAddresses([ip]), /IP_NOT_ALLOWED/, ip);
    }
    const domains = new Set(['example.com']);
    for (const target of ['//localhost/a','https://2130706433/','https://example.com.evil.test/','http://example.com/']) {
        assert.throws(() => validateDynamicUrl(new URL(target,'https://example.com/').href,domains), /URL_NOT_ALLOWED/);
    }
});

test('routed browser blocks local HTTP and WebSocket fixture', async () => {
    let hits = 0;
    const server = createServer((_req,res) => { hits++; res.end('unexpected'); });
    server.on('upgrade', (_req,socket) => { hits++; socket.destroy(); });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const port = server.address().port;
    const url = 'https://example.com/';
    const body = `<div id="ready"></div><script>
      fetch('http://127.0.0.1:${port}/').catch(()=>{});
      try { new WebSocket('ws://127.0.0.1:${port}/'); } catch {}
      document.querySelector('#ready').textContent='executed';
    </script>`;
    try {
        const html = await renderRoutedPage(url,{network:{async read(value) {
            if(value!==url) throw new Error('NOT_ALLOWED');
            return {url,status:200,contentType:'text/html',body:Buffer.from(body)};
        }}});
        assert.match(html, /<div id="ready">executed<\/div>/);
        assert.equal(hits,0);
    } finally { await new Promise(resolve=>server.close(resolve)); }
});
