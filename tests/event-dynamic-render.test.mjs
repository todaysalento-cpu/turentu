import test from 'node:test';
import assert from 'node:assert/strict';
import { renderDynamicHtml, fetchDynamicSource } from '../services/eventi/event-dynamic-render.service.js';

test('rejects oversized HTML before launching Chromium', async () => {
    await assert.rejects(renderDynamicHtml('x'.repeat(2097153)), /HTML_LIMIT/);
});
test('rejects unapproved domains before network access', async () => {
    await assert.rejects(fetchDynamicSource('https://example.com/', new Set()), /DOMAIN_NOT_APPROVED/);
});
test('renders inline JavaScript with external requests blocked', async () => {
    const html = await renderDynamicHtml(`<div id="event"></div><script>document.getElementById('event').textContent='Evento dinamico';</script>`);
    assert.match(html, /<div id="event">Evento dinamico<\/div>/);
});
