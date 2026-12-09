
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 estraiEventiFonteWeb,
 discoverEventSources
} from '../services/eventi/sources/event-source-discovery.js';

const HOST = 'regione.puglia.it';

const URL =
 'https://regione.puglia.it/seguilestelle/#comune-8';

const HTTP_URL =
 'https://regione.puglia.it/seguilestelle/';

const JOB_ID = 'a'.repeat(64);

const DYNAMIC_HTML = `
<html>
<body>
 <div id="app"></div>
 <script src="/app.js"></script>
</body>
</html>
`;

const STATIC_HTML = `
<html>
<body>
 <main>
  <article>
   <h2>
    <a href="/eventi/concerto-lecce">
     Concerto a Lecce
    </a>
   </h2>
   <time datetime="2099-12-20T21:00:00">
    20 dicembre
   </time>
  </article>
 </main>
</body>
</html>
`;

function fixture({
 html = DYNAMIC_HTML,
 status = 'PENDING',
 fail = false,
 urls = [URL]
} = {}) {

 const reads = [];
 const inspections = [];

 const network = () => ({

  async readPage(url) {

   reads.push(url);

   return html;

  }

 });

 const dynamicEnqueue = {

  async inspect(input) {

   inspections.push(input);

   if (fail) {
    throw new Error('PRIVATE_ERROR');
   }

   return {
    status,
    dynamic: true,
    score: 85,
    reasons: ['EMPTY_APPLICATION_ROOT'],
    jobId: JOB_ID,
    sourceId: '42',
    html: '<html>PRIVATE_RENDERED_HTML</html>',
    apiCandidates: [{
     url: 'https://regione.puglia.it/api/eventi',
     requiresApproval: true
    }]
   };

  }

 };

 const db = {

  async query() {

   return {
    rows: [{
     dominio: HOST,
     pagine_anteprima_eventi: [URL],
     riuso_verificato: false
    }]
   };

  }

 };

 const fetchWeb = async () => ({

  ok: true,

  async json() {

   return {
    web: {
     results: urls.map(url => ({
      url,
      title: 'Calendario eventi Puglia',
      description: 'Eventi e manifestazioni'
     }))
    }
   };

  }

 });

 return {
  reads,
  inspections,
  network,
  dynamicEnqueue,

  async extract(options = {}) {

   return estraiEventiFonteWeb(
    HOST,
    urls,
    {
     network,
     dynamicEnqueue,
     ...options
    }
   );

  },

  async discover(options = {}) {

   return discoverEventSources(
    'eventi Puglia',
    {
     db,
     key: 'test-key',
     fetchWeb,
     network,
     dynamicEnqueue,
     budget: {
      maxRequests: 1,
      maxPages: 3,
      maxDomains: 10,
      maxAnalyzed: 10
     },
     ...options
    }
   );

  }

 };

}

test('saved source invokes dynamic enqueue', async () => {

 const f = fixture();

 const result = await f.extract();

 assert.equal(f.inspections.length, 1);
 assert.equal(f.inspections[0].url, URL);
 assert.equal(f.inspections[0].html, DYNAMIC_HTML);
 assert.equal(f.inspections[0].eventCount, 0);

 assert.equal(result.pagine[0].dinamica, true);

 assert.equal(
  result.pagine[0].rendering.stato,
  'PENDING'
 );

});

test('static HTTP request excludes navigation fragment', async () => {

 const f = fixture();

 await f.extract();

 assert.deepEqual(f.reads, [HTTP_URL]);

 assert.equal(f.inspections[0].url, URL);

});

test('preserves distinct territorial jobs', async () => {

 const second = URL.replace(
  'comune-8',
  'comune-7'
 );

 const f = fixture({
  urls: [URL, second]
 });

 const result = await f.extract();

 assert.deepEqual(
  f.inspections.map(item => item.url),
  [URL, second]
 );

 assert.equal(result.pagine.length, 2);

});

test('static events bypass dynamic enqueue', async () => {

 const f = fixture({
  html: STATIC_HTML
 });

 const result = await f.extract();

 assert.ok(result.schede.length > 0);
 assert.equal(f.inspections.length, 0);

 assert.equal(
  result.pagine[0].dinamica,
  false
 );

});

test('saved source supports absent dynamic service', async () => {

 const f = fixture();

 const result = await f.extract({
  dynamicEnqueue: null
 });

 assert.equal(f.inspections.length, 0);
 assert.equal(result.pagine[0].leggibile, true);

 assert.equal(
  Object.hasOwn(result.pagine[0], 'rendering'),
  false
 );

});

test('Brave discovery invokes dynamic enqueue', async () => {

 const f = fixture();

 const sources = await f.discover();

 assert.equal(sources.length, 1);
 assert.equal(f.inspections.length, 1);
 assert.equal(f.inspections[0].url, URL);

 assert.equal(
  sources[0].pagine[0].rendering.stato,
  'PENDING'
 );

});

test('Brave discovery preserves territorial fragments', async () => {

 const second = URL.replace(
  'comune-8',
  'comune-7'
 );

 const f = fixture({
  urls: [URL, second]
 });

 const sources = await f.discover();

 assert.equal(sources.length, 1);

 assert.deepEqual(
  new Set(f.inspections.map(item => item.url)),
  new Set([URL, second])
 );

});

test('Brave discovery supports absent dynamic service', async () => {

 const f = fixture();

 const sources = await f.discover({
  dynamicEnqueue: null
 });

 assert.equal(sources.length, 1);
 assert.equal(f.inspections.length, 0);

 assert.equal(
  sources[0].pagine[0].leggibile,
  true
 );

});

test('propagates operational rendering statuses', async () => {

 for (const status of [
  'DISABLED',
  'SOURCE_NOT_REGISTERED',
  'SOURCE_DISABLED',
  'QUERY_POLICY_REQUIRED',
  'BUDGET_EXHAUSTED',
  'QUEUE_FULL',
  'UNAVAILABLE',
  'TIMEOUT',
  'RUNNING',
  'FAILED',
  'COMPLETED'
 ]) {

  const f = fixture({status});

  const result = await f.extract();

  assert.equal(
   result.pagine[0].rendering.stato,
   status
  );

  assert.equal(
   result.pagine[0].leggibile,
   true
  );

 }

});

test('rendering exception does not break extraction', async () => {

 const f = fixture({fail: true});

 const result = await f.extract();

 assert.equal(
  result.pagine[0].leggibile,
  true
 );

 assert.equal(
  result.pagine[0].rendering.stato,
  'AUTO_ENQUEUE_FAILED'
 );

 assert.ok(
  !JSON.stringify(result).includes('PRIVATE_ERROR')
 );

});

test('rendering exception does not break discovery', async () => {

 const f = fixture({fail: true});

 const sources = await f.discover();

 assert.equal(sources.length, 1);

 assert.equal(
  sources[0].pagine[0].leggibile,
  true
 );

 assert.equal(
  sources[0].pagine[0].rendering.stato,
  'AUTO_ENQUEUE_FAILED'
 );

});

test('returns bounded rendering diagnostics', async () => {

 const f = fixture();

 const result = await f.extract();

 assert.deepEqual(
  result.pagine[0].rendering,
  {
   stato: 'PENDING',
   punteggio: 85,
   motivazioni: ['EMPTY_APPLICATION_ROOT'],
   job_id: JOB_ID
  }
 );

});

test('does not expose rendered HTML or API payloads', async () => {

 const f = fixture({
  status: 'COMPLETED'
 });

 const result = await f.extract();

 const serialized = JSON.stringify(result);

 assert.ok(
  !serialized.includes('PRIVATE_RENDERED_HTML')
 );

 assert.ok(
  !serialized.includes('apiCandidates')
 );

 assert.ok(
  !serialized.includes('sourceId')
 );

 assert.ok(
  !serialized.includes('requiresApproval')
 );

});

test('completed job does not import events prematurely', async () => {

 const f = fixture({
  status: 'COMPLETED'
 });

 const result = await f.extract();

 assert.equal(result.schede.length, 0);

 assert.equal(
  result.pagine[0].rendering.stato,
  'COMPLETED'
 );

});
