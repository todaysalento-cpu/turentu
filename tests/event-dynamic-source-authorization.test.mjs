
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 createDynamicSourceAuthorization
} from '../services/eventi/event-dynamic-source-authorization.service.js';

const HOST = 'regione.puglia.it';

const URL =
 'https://regione.puglia.it/seguilestelle/#comune-8';
const SOURCE = {
  id: '123',
  dominio: HOST,
  discovery_abilitata: true,
  permission_enabled: true
};

function setup({
 rows = [SOURCE],
 allowedHosts = [HOST],
 handler
} = {}) {

 const calls = [];

 const db = {

  async query(sql, params) {

   calls.push({sql, params});

   if (handler) {
    return handler(sql, params);
   }

   return {rows};

  }

 };

 const authorization =
  createDynamicSourceAuthorization({
   db,
   allowedHosts
  });

 return {authorization, calls};

}

test('authorizes registered enabled source', async () => {

 const {authorization} = setup();

 const result = await authorization.authorize(URL);

 assert.deepEqual(result, {
  authorized: true,
  status: 'AUTHORIZED',
  sourceId: '123',
  hostname: HOST,
  navigationUrl: URL
 });

});

test('rejects unauthorized hostname', async () => {

 const {authorization, calls} = setup();

 const result = await authorization.authorize(
  'https://example.org/eventi'
 );

 assert.equal(result.authorized, false);
 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(calls.length, 0);

});

test('rejects empty environmental allowlist', async () => {

 const {authorization, calls} = setup({
  allowedHosts: []
 });

 const result = await authorization.authorize(URL);

 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(calls.length, 0);

});

test('normalizes environmental hostnames', async () => {

 const {authorization} = setup({
  allowedHosts: [' Regione.Puglia.IT ']
 });

 assert.equal(
  (await authorization.authorize(URL)).authorized,
  true
 );

});

test('rejects deceptive subdomain', async () => {

 const {authorization, calls} = setup();

 const result = await authorization.authorize(
  'https://regione.puglia.it.example.org/eventi'
 );

 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(calls.length, 0);

});

test('does not automatically authorize www hostname', async () => {

 const {authorization, calls} = setup();

 const result = await authorization.authorize(
  'https://www.regione.puglia.it/eventi'
 );

 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(calls.length, 0);

});

test('rejects sensitive fragments', async () => {

 const {authorization, calls} = setup();

 const result = await authorization.authorize(
  'https://regione.puglia.it/#token-123'
 );

 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(calls.length, 0);

});

test('rejects insecure HTTP', async () => {

 const {authorization, calls} = setup();

 const result = await authorization.authorize(
  'http://regione.puglia.it/eventi'
 );

 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(calls.length, 0);

});

test('rejects credentials in URL', async () => {

 const {authorization, calls} = setup();

 const result = await authorization.authorize(
  'https://user:password@regione.puglia.it/eventi'
 );

 assert.equal(result.status, 'URL_NOT_ALLOWED');
 assert.equal(calls.length, 0);

});

test('rejects invalid input', async () => {

 const {authorization, calls} = setup();

 for (const value of [
  null, undefined, '', 123, {}, []
 ]) {

  const result = await authorization.authorize(value);

  assert.equal(result.status, 'URL_NOT_ALLOWED');

 }

 assert.equal(calls.length, 0);

});

test('rejects source not registered in database', async () => {

 const {authorization} = setup({
  rows: []
 });

 const result = await authorization.authorize(URL);

 assert.equal(result.authorized, false);
 assert.equal(result.status, 'SOURCE_NOT_REGISTERED');
 assert.equal(result.sourceId, null);

});

test('rejects disabled source', async () => {

 const {authorization} = setup({
rows: [{
  ...SOURCE,
  permission_enabled: false
}]
 });

 const result = await authorization.authorize(URL);

 assert.equal(result.status, 'SOURCE_DISABLED');
 assert.equal(result.authorized, false);

});

test('requires explicit boolean authorization', async () => {

 for (const value of [null, undefined, 1, 'true']) {

  const {authorization} = setup({
   rows: [{
    ...SOURCE,
    permission_enabled: value
   }]
  });

  assert.equal(
   (await authorization.authorize(URL)).status,
   'SOURCE_DISABLED'
  );

 }

});

test('rejects mismatched database hostname', async () => {

 const {authorization} = setup({
  rows: [{
   ...SOURCE,
   dominio: 'example.org'
  }]
 });

 const result = await authorization.authorize(URL);

 assert.equal(result.status, 'SOURCE_DOMAIN_MISMATCH');
 assert.equal(result.authorized, false);

});

test('preserves PostgreSQL BIGINT precision', async () => {

 const id = '9223372036854775807';

 const {authorization} = setup({
  rows: [{
   ...SOURCE,
   id
  }]
 });

 const result = await authorization.authorize(URL);

 assert.equal(result.authorized, true);
 assert.equal(result.sourceId, id);

});

test('rejects invalid database identifiers', async () => {

 for (const id of [
  null, undefined, 123, '', '0', '-1', 'abc', '1.5'
 ]) {

  const {authorization} = setup({
   rows: [{
    ...SOURCE,
    id
   }]
  });

  const result = await authorization.authorize(URL);

  assert.equal(result.status, 'SOURCE_ID_INVALID');

 }

});

test('rejects missing database client', async () => {

 const authorization =
  createDynamicSourceAuthorization({
   allowedHosts: [HOST]
  });

 const result = await authorization.authorize(URL);

 assert.equal(result.status, 'DATABASE_UNAVAILABLE');
 assert.equal(result.authorized, false);

});

test('fails closed on database error', async () => {

 const {authorization} = setup({
  handler: () => {
   throw new Error('Database connection lost');
  }
 });

 const result = await authorization.authorize(URL);

 assert.equal(result.status, 'DATABASE_UNAVAILABLE');
 assert.equal(result.authorized, false);

});

test('uses parameterized PostgreSQL query', async () => {

 const {authorization, calls} = setup();

 await authorization.authorize(URL);

 assert.equal(calls.length, 1);

 assert.match(
  calls[0].sql,
  /WHERE dominio = \$1/
 );

 assert.deepEqual(calls[0].params, [HOST]);

});

test('preserves distinct territorial navigation URLs', async () => {

 const {authorization} = setup();

 const first = await authorization.authorize(URL);

 const second = await authorization.authorize(
  URL.replace('comune-8', 'comune-7')
 );

 assert.equal(first.authorized, true);
 assert.equal(second.authorized, true);
 assert.equal(first.sourceId, second.sourceId);

 assert.notEqual(
  first.navigationUrl,
  second.navigationUrl
 );

});

test('rechecks authorization after source revocation', async () => {

 let enabled = true;

 const {authorization, calls} = setup({

  handler: () => ({
   rows: [{
    ...SOURCE,
    permission_enabled: enabled
   }]
  })

 });

 const first = await authorization.authorize(URL);

 assert.equal(first.authorized, true);

 enabled = false;

 const second = await authorization.authorize(URL);

 assert.equal(second.authorized, false);
 assert.equal(second.status, 'SOURCE_DISABLED');
 assert.equal(calls.length, 2);

});

test('authorization does not grant image download rights', async () => {

 const {authorization} = setup({
  rows: [{
   ...SOURCE,
   download_abilitato: false,
   licenza: null
  }]
 });

 const result = await authorization.authorize(URL);

 assert.equal(result.authorized, true);

 assert.equal(
  Object.hasOwn(result, 'download_abilitato'),
  false
 );

 assert.equal(
  Object.hasOwn(result, 'licenza'),
  false
 );

});

test('database errors do not expose internal details', async () => {

 const {authorization} = setup({
  handler: () => {
   throw new Error('PRIVATE_DATABASE_DETAILS');
  }
 });

 const result = await authorization.authorize(URL);

 assert.equal(result.status, 'DATABASE_UNAVAILABLE');

 assert.ok(
  !JSON.stringify(result).includes(
   'PRIVATE_DATABASE_DETAILS'
  )
 );

});

function setupTimeoutAuthorization(handler) {

 const db = {
  async query(sql, params) {
   return handler(sql, params);
  }
 };

 return createDynamicSourceAuthorization({
  db,
  allowedHosts: [HOST],
  timeoutMs: 100
 });

}

test('authorization fails closed on application deadline', async () => {

 const authorization = setupTimeoutAuthorization(
  () => new Promise(resolve => {
   setTimeout(() => {
    resolve({rows: [SOURCE]});
   }, 250);
  })
 );

 const result = await authorization.authorize(URL);

 assert.equal(result.authorized, false);
 assert.equal(result.status, 'DATABASE_TIMEOUT');
 assert.equal(result.sourceId, null);

});

test('authorization propagates PostgreSQL statement timeout', async () => {

 const authorization = setupTimeoutAuthorization(
  () => {

   const error = new Error(
    'canceling statement due to statement timeout'
   );

   error.code = '57014';

   throw error;

  }
 );

 const result = await authorization.authorize(URL);

 assert.equal(result.authorized, false);
 assert.equal(result.status, 'DATABASE_TIMEOUT');
 assert.equal(result.sourceId, null);

});

test('authorization propagates driver query timeout', async () => {

 const authorization = setupTimeoutAuthorization(
  () => {
   throw new Error('Query read timeout');
  }
 );

 const result = await authorization.authorize(URL);

 assert.equal(result.authorized, false);
 assert.equal(result.status, 'DATABASE_TIMEOUT');

});

test('late successful database response cannot authorize source', async () => {

 let complete;

 const pending = new Promise(resolve => {
  complete = resolve;
 });

 const authorization = setupTimeoutAuthorization(
  () => pending
 );

 let result;

 try {

  result = await authorization.authorize(URL);

  assert.equal(result.authorized, false);
  assert.equal(result.status, 'DATABASE_TIMEOUT');
  assert.equal(result.sourceId, null);

 } finally {

  complete({rows: [SOURCE]});

 }

 await new Promise(resolve => setImmediate(resolve));

 assert.equal(result.authorized, false);
 assert.equal(result.status, 'DATABASE_TIMEOUT');
 assert.equal(result.sourceId, null);

});

test('authorization timeout does not expose database details', async () => {

 const authorization = setupTimeoutAuthorization(
  () => {

   const error = new Error(
    'PRIVATE_DATABASE_DETAILS timeout'
   );

   error.code = '57014';

   throw error;

  }
 );

 const result = await authorization.authorize(URL);

 assert.equal(result.status, 'DATABASE_TIMEOUT');

 assert.ok(
  !JSON.stringify(result).includes(
   'PRIVATE_DATABASE_DETAILS'
  )
 );

});

test('authorization rejects excess concurrent requests', async () => {

 let complete;
 let calls = 0;

 const pending = new Promise(resolve => {
  complete = resolve;
 });

 const authorization = setupTimeoutAuthorization(
  () => {

   calls++;

   return pending;

  }
 );

 const first = authorization.authorize(URL);
 const second = authorization.authorize(URL);

 try {

  const third = await authorization.authorize(URL);

  assert.equal(third.authorized, false);
  assert.equal(third.status, 'DATABASE_TIMEOUT');
  assert.equal(calls, 2);

 } finally {

  complete({rows: [SOURCE]});

  await Promise.all([first, second]);

 }

});

test('authorization recovers after database timeout', async () => {

 let calls = 0;

 const authorization = setupTimeoutAuthorization(
  () => {

   calls++;

   if (calls === 1) {

    const error = new Error('statement timeout');

    error.code = '57014';

    throw error;

   }

   return {rows: [SOURCE]};

  }
 );

 const first = await authorization.authorize(URL);

 assert.equal(first.authorized, false);
 assert.equal(first.status, 'DATABASE_TIMEOUT');

 const second = await authorization.authorize(URL);

 assert.equal(second.authorized, true);
 assert.equal(second.status, 'AUTHORIZED');
 assert.equal(second.sourceId, SOURCE.id);

});

test('unauthorized URL never consumes database capacity', async () => {

 let calls = 0;

 const authorization = setupTimeoutAuthorization(
  () => {

   calls++;

   return {rows: [SOURCE]};

  }
 );

 const denied = await authorization.authorize(
  'https://example.org/eventi'
 );

 assert.equal(denied.status, 'URL_NOT_ALLOWED');
 assert.equal(calls, 0);

 const allowed = await authorization.authorize(URL);

 assert.equal(allowed.authorized, true);
 assert.equal(calls, 1);

});

