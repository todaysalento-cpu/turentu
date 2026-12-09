
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 detectDynamicEventPage
} from '../services/eventi/event-dynamic-detection.service.js';

function detect(html, options = {}) {

 return detectDynamicEventPage(html, {
  url: 'https://example.org/eventi',
  ...options
 });

}

test('rejects invalid HTML', () => {

 for (const html of [null, undefined, 123, {}, '', ' ']) {

  const result = detect(html);

  assert.equal(result.dynamic, false);
  assert.equal(result.score, 0);

 }

});

test('rejects oversized HTML', () => {

 const result = detect('x'.repeat(2097153));

 assert.equal(result.dynamic, false);

});

test('does not render pages with recognized events', () => {

 const result = detect(
  '<div id="root"></div><script src="/app.js"></script>',
  { eventCount: 5 }
 );

 assert.equal(result.dynamic, false);
 assert.equal(result.score, 0);
 assert.deepEqual(result.reasons, [
  'EVENTS_ALREADY_AVAILABLE'
 ]);

});

test('detects empty React application', () => {

 const result = detect(`
  <div id="root"></div>
  <script src="/bundle.js"></script>
 `);

 assert.equal(result.dynamic, true);
 assert.ok(result.reasons.includes('EMPTY_APPLICATION_ROOT'));

});

test('detects empty Vue application', () => {

 const result = detect(`
  <div id="app"></div>
  <script type="module" src="/app.js"></script>
 `);

 assert.equal(result.dynamic, true);

});

test('detects empty Next.js application', () => {

 const result = detect(`
  <div id="__next"></div>
  <script src="/_next/static/app.js"></script>
 `);

 assert.equal(result.dynamic, true);

});

test('detects empty Nuxt application', () => {

 const result = detect(`
  <div id="__nuxt"></div>
  <script src="/_nuxt/app.js"></script>
 `);

 assert.equal(result.dynamic, true);

});

test('detects Angular application', () => {

 const result = detect(`
  <app-root></app-root>
  <script src="/main.js"></script>
 `);

 assert.equal(result.dynamic, true);

});

test('detects custom JavaScript event portal', () => {

 const result = detect(`
  <h1>Calendario manifestazioni</h1>
  <div id="event-list"></div>
  <script src="/eventi-config.js"></script>
 `);

 assert.equal(result.dynamic, true);
 assert.ok(result.reasons.includes('EMPTY_EVENT_CONTAINER'));

});

test('detects inline fetch requests', () => {

 const result = detect(`
  <div id="eventi"></div>
  <script>
   fetch('/api/eventi').then(r => r.json());
  </script>
 `);

 assert.equal(result.dynamic, true);
 assert.ok(result.reasons.includes('INLINE_API_REQUESTS'));

});

test('detects inline Axios requests', () => {

 const result = detect(`
  <div id="agenda"></div>
  <script>
   axios.get('/api/events');
  </script>
 `);

 assert.equal(result.dynamic, true);

});

test('detects XMLHttpRequest', () => {

 const result = detect(`
  <div id="calendar"></div>
  <script>
   const request = new XMLHttpRequest();
  </script>
 `);

 assert.equal(result.dynamic, true);

});

test('detects jQuery AJAX requests', () => {

 const result = detect(`
  <div id="calendario"></div>
  <script>
   $.ajax({url:'/api/events'});
  </script>
 `);

 assert.equal(result.dynamic, true);

});

test('detects JavaScript requirement', () => {

 const result = detect(`
  <noscript>Enable JavaScript to continue</noscript>
  <script src="/main.js"></script>
 `);

 assert.equal(result.dynamic, true);
 assert.ok(result.reasons.includes('JAVASCRIPT_REQUIRED'));

});

test('detects territorial navigation fragment', () => {

 const result = detect(`
  <div id="content"></div>
  <script src="/eventi-config.js"></script>
 `, {
  url: 'https://regione.puglia.it/seguilestelle/#comune-8'
 });

 assert.equal(result.dynamic, true);
 assert.ok(result.reasons.includes('NAVIGATION_FRAGMENT'));

});

test('fragment alone does not trigger rendering', () => {

 const result = detect(`
  <h1>Informazioni</h1>
  <p>Contenuto statico.</p>
 `, {
  url: 'https://example.org/eventi#programma'
 });

 assert.equal(result.dynamic, false);

});

test('static empty calendar does not trigger rendering', () => {

 const result = detect(`
  <h1>Calendario eventi</h1>
  <div id="calendar"></div>
 `);

 assert.equal(result.dynamic, false);

});

test('simple analytics script does not trigger rendering', () => {

 const result = detect(`
  <h1>Informazioni</h1>
  <p>Pagina informativa.</p>
  <script src="/analytics.js"></script>
 `);

 assert.equal(result.dynamic, false);

});

test('static page with substantial content remains static', () => {

 const result = detect(`
  <main>
   <h1>Informazioni sul territorio</h1>
   <p>${'Informazioni turistiche. '.repeat(100)}</p>
  </main>
  <script src="/analytics.js"></script>
 `);

 assert.equal(result.dynamic, false);

});

test('populated framework root remains static', () => {

 const result = detect(`
  <div id="root">
   <main>
    <p>${'Contenuto informativo. '.repeat(100)}</p>
   </main>
  </div>
  <script src="/bundle.js"></script>
 `);

 assert.equal(result.dynamic, false);

});

test('recognizes module scripts', () => {

 const result = detect(`
  <div id="app"></div>
  <script type="module" src="/app.js"></script>
 `);

 assert.ok(result.reasons.includes('MODULE_SCRIPTS'));

});

test('score never exceeds 100', () => {

 const result = detect(`
  <div id="root"></div>
  <div id="calendar"></div>
  <noscript>Enable JavaScript</noscript>
  <script type="module" src="/app.js"></script>
  <script>fetch('/api/eventi');</script>
 `, {
  url: 'https://example.org/eventi#comune-8'
 });

 assert.equal(result.dynamic, true);
 assert.equal(result.score, 100);

});

test('invalid URL does not interrupt detection', () => {

 const result = detect(`
  <div id="root"></div>
  <script src="/app.js"></script>
 `, {
  url: 'invalid-url'
 });

 assert.equal(result.dynamic, true);

});

test('detection returns consistent result structure', () => {

 const result = detect('<p>Pagina statica</p>');

 assert.equal(typeof result.dynamic, 'boolean');
 assert.equal(typeof result.score, 'number');
 assert.ok(Array.isArray(result.reasons));
 assert.ok(result.score >= 0);
 assert.ok(result.score <= 100);

});
