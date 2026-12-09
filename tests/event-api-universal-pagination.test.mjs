
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 extractApiPages
} from '../services/eventi/event-api-pagination.service.js';

const url =
 'https://example.org/api/eventi?app_code=78887';

const row = id => ({
 id,
 nome: 'Evento ' + id,
 inizio: '01-01-2027 20:00'
});

const ok = body => ({
 status: 200,
 body
});

const ids = result =>
 result.events.map(e => e.externalId);

const offsetConfig = {
 mode: 'offset',
 pageSize: 2,
 sizeParam: 'limit',
 hasMorePath: ['hasMore']
};

const cursorConfig = {
 mode: 'cursor',
 nextCursorPath: ['nextCursor'],
 hasMorePath: ['hasMore']
};

test('page pagination extracts all records', async () => {
 const requests = [];

 const result = await extractApiPages({
  url,

  fetchJson: async raw => {
   const u = new URL(raw);
   const page = Number(
    u.searchParams.get('page')
   );

   requests.push(page);

   return ok({
    data: [row(page)],
    meta: {
     current_page: page,
     last_page: 3,
     total: 3
    }
   });
  }
 });

 assert.equal(result.complete, true);
 assert.deepEqual(requests, [1, 2, 3]);
 assert.deepEqual(ids(result), ['1', '2', '3']);
});

test('supports zero-based page pagination', async () => {
 const requests = [];

 const result = await extractApiPages({
  url,

  paginationConfig: {
   mode: 'page',
   param: 'pageNumber',
   firstPage: 0
  },

  fetchJson: async raw => {
   const page = Number(
    new URL(raw).searchParams.get('pageNumber')
   );

   requests.push(page);

   return ok({
    data: [row(page + 1)],
    meta: {
     current_page: page,
     last_page: 1,
     total: 2
    }
   });
  }
 });

 assert.equal(result.complete, true);
 assert.deepEqual(requests, [0, 1]);
});

test('offset pagination extracts all records', async () => {
 const requests = [];

 const result = await extractApiPages({
  url,
  paginationConfig: offsetConfig,

  fetchJson: async raw => {
   const u = new URL(raw);

   const offset = Number(
    u.searchParams.get('offset')
   );

   requests.push(offset);

   assert.equal(
    u.searchParams.get('limit'),
    '2'
   );

   return ok({
    data: offset === 0
     ? [row(1), row(2)]
     : [row(3), row(4)],

    meta: { total: 4 },

    hasMore: offset === 0
   });
  }
 });

 assert.equal(result.complete, true);
 assert.deepEqual(requests, [0, 2]);
 assert.deepEqual(ids(result), ['1', '2', '3', '4']);
});

test('offset supports continuation without total', async () => {
 const result = await extractApiPages({
  url,
  paginationConfig: offsetConfig,

  fetchJson: async raw => {
   const offset = Number(
    new URL(raw).searchParams.get('offset')
   );

   return ok({
    data: offset === 0
     ? [row(1), row(2)]
     : [row(3)],

    hasMore: offset === 0
   });
  }
 });

 assert.equal(result.complete, true);
 assert.deepEqual(ids(result), ['1', '2', '3']);
});

test('cursor pagination extracts all records', async () => {
 const requests = [];

 const result = await extractApiPages({
  url,
  paginationConfig: cursorConfig,

  fetchJson: async raw => {
   const cursor = new URL(raw)
    .searchParams.get('cursor');

   requests.push(cursor);

   return ok({
    data: cursor === null
     ? [row(1)]
     : [row(2)],

    nextCursor: cursor === null
     ? 'next_123'
     : null,

    hasMore: cursor === null,

    meta: { total: 2 }
   });
  }
 });

 assert.equal(result.complete, true);
 assert.deepEqual(requests, [null, 'next_123']);
 assert.deepEqual(ids(result), ['1', '2']);
});

test('cursor pagination rejects repeated cursor', async () => {
 let calls = 0;

 const result = await extractApiPages({
  url,
  paginationConfig: cursorConfig,

  fetchJson: async () => {
   calls++;

   return ok({
    data: [row(calls)],
    nextCursor: 'same_cursor',
    hasMore: true
   });
  }
 });

 assert.equal(result.complete, false);
 assert.equal(calls, 2);

 assert.ok(
  result.warnings.includes('REPEATED_CURSOR')
 );
});

test('cursor rejects unsafe continuation values', async () => {
 let calls = 0;

 const result = await extractApiPages({
  url,
  paginationConfig: cursorConfig,

  fetchJson: async () => {
   calls++;

   return ok({
    data: [row(1)],
    nextCursor: 'https://other.example/private',
    hasMore: true
   });
  }
 });

 assert.equal(result.complete, false);
 assert.equal(calls, 1);

 assert.ok(
  result.warnings.includes('INVALID_CURSOR')
 );
});

test('cursor detects missing continuation metadata', async () => {
 const result = await extractApiPages({
  url,
  paginationConfig: cursorConfig,

  fetchJson: async () => ok({
   data: [row(1)]
  })
 });

 assert.equal(result.complete, false);

 assert.ok(
  result.warnings.includes('MISSING_CURSOR')
 );
});

test('single mode extracts root arrays', async () => {
 const result = await extractApiPages({
  url,

  paginationConfig: {
   mode: 'single'
  },

  fetchJson: async () => ok([
   row(1),
   row(2)
  ])
 });

 assert.equal(result.complete, true);
 assert.equal(result.pages, 1);
 assert.deepEqual(ids(result), ['1', '2']);

 assert.deepEqual(
  result.fieldMapping.arrayPath,
  []
 );
});

test('single mode extracts nested event arrays', async () => {
 const result = await extractApiPages({
  url,

  paginationConfig: {
   mode: 'single'
  },

  fetchJson: async () => ok({
   payload: {
    events: [row(1), row(2)]
   }
  })
 });

 assert.equal(result.complete, true);

 assert.deepEqual(
  result.fieldMapping.arrayPath,
  ['payload', 'events']
 );
});

test('detects changed totals across pages', async () => {
 let calls = 0;

 const result = await extractApiPages({
  url,

  fetchJson: async () => {
   calls++;

   return ok({
    data: [row(calls)],

    meta: {
     current_page: calls,
     last_page: 3,
     total: calls === 1 ? 3 : 4
    }
   });
  }
 });

 assert.equal(result.complete, false);

 assert.ok(
  result.warnings.includes('TOTAL_CHANGED')
 );
});

test('detects incorrect current page', async () => {
 const result = await extractApiPages({
  url,

  fetchJson: async () => ok({
   data: [row(1)],

   meta: {
    current_page: 9,
    last_page: 10,
    total: 10
   }
  })
 });

 assert.equal(result.complete, false);

 assert.ok(
  result.warnings.includes('PAGE_MISMATCH')
 );
});

test('detects conflicting pagination metadata', async () => {
 const result = await extractApiPages({
  url,

  paginationConfig: {
   mode: 'page',
   hasMorePath: ['hasMore']
  },

  fetchJson: async () => ok({
   data: [row(1)],

   meta: {
    current_page: 1,
    last_page: 1
   },

   hasMore: true
  })
 });

 assert.equal(result.complete, false);

 assert.ok(
  result.warnings.includes('PAGINATION_CONFLICT')
 );
});

test('429 stops cursor pagination', async () => {
 let calls = 0;

 const result = await extractApiPages({
  url,
  paginationConfig: cursorConfig,

  fetchJson: async () => {
   calls++;

   if (calls === 2) {
    return { status: 429 };
   }

   return ok({
    data: [row(1)],
    nextCursor: 'next_123',
    hasMore: true
   });
  }
 });

 assert.equal(calls, 2);
 assert.equal(result.complete, false);

 assert.ok(
  result.warnings.includes('RATE_LIMIT')
 );
});

test('record limit prevents oversized extraction', async () => {
 const result = await extractApiPages({
  url,
  maxRecords: 2,

  paginationConfig: {
   mode: 'single'
  },

  fetchJson: async () => ok({
   data: [row(1), row(2), row(3)]
  })
 });

 assert.equal(result.events.length, 2);
 assert.equal(result.complete, false);

 assert.ok(
  result.warnings.includes('RECORD_LIMIT')
 );
});

test('recognizes explicitly empty API results', async () => {
 const result = await extractApiPages({
  url,

  fetchJson: async () => ok({
   data: [],
   meta: { total: 0 }
  })
 });

 assert.equal(result.complete, true);
 assert.equal(result.events.length, 0);
});

test('partial duplicates must prevent false completion', async () => {
 let calls = 0;

 const result = await extractApiPages({
  url,

  fetchJson: async () => {
   calls++;

   return ok({
    data: calls === 1
     ? [row(1), row(2)]
     : [row(2), row(3)],

    meta: {
     current_page: calls,
     last_page: 2
    }
   });
  }
 });

 assert.equal(result.complete, false);
});

test('single mode detects duplicate records', async () => {
 const result = await extractApiPages({
  url,

  paginationConfig: {
   mode: 'single'
  },

  fetchJson: async () => ok({
   data: [row(1), row(1), row(2)]
  })
 });

 assert.equal(result.complete, false);
});

test('offset must not skip records after short page', async () => {
 const requests = [];

 const result = await extractApiPages({
  url,

  paginationConfig: {
   ...offsetConfig,
   pageSize: 5
  },

  fetchJson: async raw => {
   const offset = Number(
    new URL(raw).searchParams.get('offset')
   );

   requests.push(offset);

   if (offset === 0) {
    return ok({
     data: [row(1), row(2)],
     meta: { total: 4 },
     hasMore: true
    });
   }

   if (offset === 2) {
    return ok({
     data: [row(3), row(4)],
     meta: { total: 4 },
     hasMore: false
    });
   }

   return ok({
    data: [],
    meta: { total: 4 },
    hasMore: false
   });
  }
 });

 assert.equal(result.complete, true);
 assert.deepEqual(requests, [0, 2]);
});

test('rejects conflicting pagination aliases before transport', async () => {
 let calls = 0;

 await assert.rejects(
  extractApiPages({
   url: url + '&page=1&pageNumber=2',

   fetchJson: async () => {
    calls++;

    return ok({
     data: [row(1)],
     meta: { last_page: 1 }
    });
   }
  }),
  /PAGINATION_PARAM_CONFLICT/
 );

 assert.equal(calls, 0);
});

test('rejects sensitive URL parameters before transport', async () => {
 let calls = 0;

 await assert.rejects(
  extractApiPages({
   url: url + '&token=private',

   fetchJson: async () => {
    calls++;

    return ok({
     data: [row(1)],
     meta: { last_page: 1 }
    });
   }
  }),
  /INVALID/
 );

 assert.equal(calls, 0);
});

test('rejects unsafe configured mapping before transport', async () => {
 let calls = 0;

 await assert.rejects(
  extractApiPages({
   url,

   fieldMapping: {
    arrayPath: ['__proto__'],

    fields: {
     title: ['nome'],
     start: ['inizio']
    }
   },

   fetchJson: async () => {
    calls++;

    return ok({
     data: [row(1)]
    });
   }
  }),
  /INVALID/
 );

 assert.equal(calls, 0);
});

test('accepts explicit empty terminal offset page', async () => {
 const result = await extractApiPages({
  url,
  paginationConfig: offsetConfig,

  fetchJson: async raw => {
   const offset = Number(
    new URL(raw).searchParams.get('offset')
   );

   return ok({
    data: offset === 0
     ? [row(1), row(2)]
     : [],

    hasMore: offset === 0
   });
  }
 });

 assert.equal(result.complete, true);
 assert.deepEqual(ids(result), ['1', '2']);
});
