
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 extractApiPages
} from '../services/eventi/event-api-pagination.service.js';

// V3.4.4D.2D.4E.8
// Detail Enrichment Security Tests

const BASE =
 'https://example.org/api/eventi?app_code=78887';

const detail = id =>
 `https://example.org/api/eventi/${id}?app_code=78887`;

function event(id) {
 return {
  id,
  nome: `Evento ${id}`,
  inizio: '20-12-2026 20:00',
  fine: '20-12-2026 22:00'
 };
}

function fixture(options = {}) {
 const calls = [];

 const records = [
  event(1),
  event(2),
  event(3)
 ];

 const settings = {
  url: BASE,

  paginationConfig: {
   mode: 'single'
  },

  detailUrl: detail,

  async fetchJson(rawUrl) {
   calls.push(rawUrl);

   const url = new URL(rawUrl);

   if (url.pathname === '/api/eventi') {
    return {
     status: 200,
     body: {
      data: records,
      meta: {
       total: records.length
      }
     }
    };
   }

   const id = Number(
    url.pathname.split('/').pop()
   );

   if (options.detailResponse) {
    return options.detailResponse(id);
   }

   return {
    status: 200,
    body: {
     data: {
      ...event(id),
      descrizione: `Descrizione ${id}`,
      card_images: [
       `https://example.org/images/${id}.jpg`
      ]
     }
    }
   };
  },

  ...options.settings
 };

 return {
  calls,
  run: () => extractApiPages(settings)
 };
}

async function rejectsBeforeDetail(
 detailUrl,
 expected
) {
 const f = fixture({
  settings: {
   detailUrl
  }
 });

 await assert.rejects(
  f.run,
  expected
 );

 // Only the initial list request is allowed.
 assert.equal(f.calls.length, 1);
}

test('accepts valid HTTPS detail enrichment', async () => {
 const f = fixture();
 const result = await f.run();

 assert.equal(result.complete, true);
 assert.equal(result.events.length, 3);
 assert.equal(result.details, 3);
 assert.equal(f.calls.length, 4);

 assert.equal(
  result.events[0].descriptionHtml,
  'Descrizione 1'
 );

 assert.ok(
  result.events[0].imageCandidates.includes(
   'https://example.org/images/1.jpg'
  )
 );
});

test('rejects foreign detail origin before transport', async () => {
 await rejectsBeforeDetail(
  id => `https://other.example.org/api/eventi/${id}?app_code=78887`,
  /UNAPPROVED_API_ORIGIN/
 );
});

test('rejects HTTP detail URLs before transport', async () => {
 await rejectsBeforeDetail(
  id => `http://example.org/api/eventi/${id}?app_code=78887`,
  /UNAPPROVED_API_ORIGIN|INVALID/
 );
});

test('rejects sensitive detail parameters before transport', async () => {
 await rejectsBeforeDetail(
  id => `${detail(id)}&token=private`,
  /INVALID/
 );
});

test('rejects duplicate detail parameters before transport', async () => {
 await rejectsBeforeDetail(
  id => `${detail(id)}&app_code=78887`,
  /INVALID/
 );
});

test('rejects detail cursors before transport', async () => {
 await rejectsBeforeDetail(
  id => `${detail(id)}&cursor=abc123`,
  /INVALID/
 );
});

test('rejects changed territorial filters', async () => {
 await rejectsBeforeDetail(
  id => `https://example.org/api/eventi/${id}?app_code=78886`,
  /DETAIL_FILTER_MISMATCH/
 );
});

test('rejects missing territorial filters', async () => {
 await rejectsBeforeDetail(
  id => `https://example.org/api/eventi/${id}`,
  /DETAIL_FILTER_MISMATCH/
 );
});

test('rejects mismatched detail event identifiers', async () => {
 const f = fixture({
  detailResponse(id) {
   return {
    status: 200,
    body: {
     data: {
      ...event(id + 100),
      descrizione: 'Wrong event'
     }
    }
   };
  }
 });

 const result = await f.run();

 assert.equal(result.details, 0);
 assert.equal(result.events.length, 3);

 assert.ok(
  result.warnings.includes(
   'DETAIL_ID_MISMATCH'
  )
 );

 assert.ok(
  result.events.every(
   e => e.descriptionHtml !== 'Wrong event'
  )
 );
});

test('429 stops further detail requests', async () => {
 const f = fixture({
  detailResponse() {
   return {
    status: 429,
    body: null
   };
  }
 });

 const result = await f.run();

 assert.equal(f.calls.length, 2);
 assert.equal(result.details, 0);
 assert.equal(result.events.length, 3);

 assert.ok(
  result.warnings.includes('RATE_LIMIT')
 );
});

test('enforces maximum detail requests', async () => {
 const f = fixture({
  settings: {
   maxDetails: 1
  }
 });

 const result = await f.run();

 assert.equal(result.details, 1);
 assert.equal(result.events.length, 3);
 assert.equal(f.calls.length, 2);
});

test('handles invalid detail JSON bodies', async () => {
 const f = fixture({
  detailResponse() {
   return {
    status: 200,
    body: 'invalid JSON'
   };
  }
 });

 const result = await f.run();

 assert.equal(result.details, 0);
 assert.equal(result.events.length, 3);
 assert.equal(f.calls.length, 4);

 assert.ok(
  result.warnings.includes(
   'HTTP_OR_JSON_ERROR'
  )
 );
});
