
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 discoverEventSources,
 estraiEventiFonteWeb
} from '../services/eventi/sources/event-source-discovery.js';

const HOST = 'regione.puglia.it';

const BASE =
 'https://regione.puglia.it/seguilestelle/';

const LECCE = BASE + '#comune-8';
const BRINDISI = BASE + '#comune-7';

function setup(urls = [LECCE, BRINDISI]) {

 const reads = [];
 const queries = [];
 const networks = [];

 const network = options => {

  networks.push(options);

  return {

   async readPage(url) {

    reads.push(String(url));

    return `
     <html>
      <body>
       <div id="root"></div>
       <script src="/app.js"></script>
      </body>
     </html>
    `;

   }

  };

 };

 const db = {

  async query(sql, params) {

   queries.push({sql, params});

   return {rows: []};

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
      description: 'Manifestazioni e spettacoli'
     }))
    }
   };

  }

 });

 async function discover() {

  return discoverEventSources('eventi Puglia', {
   db,
   key: 'test-key',
   fetchWeb,
   network,
   budget: {
    maxRequests: 1,
    maxDomains: 10,
    maxAnalyzed: 10,
    maxPages: 2
   }
  });

 }

 return {
  reads,
  queries,
  networks,
  network,
  discover
 };

}

test('discovery preserves territorial fragments', async () => {

 const {discover} = setup();

 const sources = await discover();

 assert.equal(sources.length, 1);

 const urls = sources[0].pagine.map(page => page.url);

 assert.ok(urls.includes(LECCE));
 assert.ok(urls.includes(BRINDISI));

});

test('discovery keeps territorial pages distinct', async () => {

 const {discover} = setup();

 const sources = await discover();

 assert.equal(sources[0].pagine.length, 2);

});

test('HTTP reader never receives fragments', async () => {

 const {discover, reads} = setup();

 await discover();

 assert.equal(reads.length, 2);

 assert.ok(
  reads.every(url => url === BASE)
 );

});

test('deduplicates identical navigation URLs', async () => {

 const {discover} = setup([
  LECCE,
  LECCE,
  BRINDISI
 ]);

 const sources = await discover();

 assert.equal(sources[0].pagine.length, 2);

});

test('removes tracking parameters without losing fragment', async () => {

 const {discover} = setup([
  BASE + '?utm_source=test#comune-8'
 ]);

 const sources = await discover();

 assert.ok(
  sources[0].pagine.some(page => page.url === LECCE)
 );

});

test('rejects sensitive navigation fragments', async () => {

 const {discover, reads} = setup([
  BASE + '#token-123'
 ]);

 const sources = await discover();

 assert.deepEqual(sources, []);
 assert.equal(reads.length, 0);

});

test('saved source preserves territorial pages', async () => {

 const {network} = setup();

 const result = await estraiEventiFonteWeb(
  HOST,
  [LECCE, BRINDISI],
  {network}
 );

 const urls = result.pagine.map(page => page.url);

 assert.ok(urls.includes(LECCE));
 assert.ok(urls.includes(BRINDISI));

});

test('saved source uses fragment-free HTTP URLs', async () => {

 const {network, reads} = setup();

 await estraiEventiFonteWeb(
  HOST,
  [LECCE, BRINDISI],
  {network}
 );

 assert.ok(reads.includes(BASE));

 assert.ok(
  reads.every(url => !new URL(url).hash)
 );

});

test('saved source rejects unrelated domains', async () => {

 const {network, reads} = setup();

 await estraiEventiFonteWeb(
  HOST,
  [
   LECCE,
   'https://example.org/eventi'
  ],
  {network}
 );

 assert.ok(
  reads.every(url => new URL(url).hostname === HOST)
 );

});

test('saved source rejects invalid fragments', async () => {

 const {network} = setup();

 const result = await estraiEventiFonteWeb(
  HOST,
  [
   LECCE,
   BASE + '#password'
  ],
  {network}
 );

 assert.ok(
  result.pagine.some(page => page.url === LECCE)
 );

 assert.ok(
  result.pagine.every(page =>
   !page.url.includes('#password')
  )
 );

});

test('ordinary static URLs remain supported', async () => {

 const {discover} = setup([BASE]);

 const sources = await discover();

 assert.ok(
  sources[0].pagine.some(page => page.url === BASE)
 );

});

test('network allowlist contains hostname only', async () => {

 const {discover, networks} = setup();

 await discover();

 assert.equal(networks.length, 1);

 assert.deepEqual(
  [...networks[0].domains],
  [HOST]
 );

});
