
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

import {
 createDynamicSourceAuthorization
} from '../services/eventi/event-dynamic-source-authorization.service.js';


test('dynamic source authorization with real PostgreSQL', async t => {

 const password = process.env.EVENT_API_TEST_PASSWORD;

 assert.ok(password, 'EVENT_API_TEST_PASSWORD_REQUIRED');

 const pool = new pg.Pool({
  host: '127.0.0.1',
  port: 5432,
  database: 'turentu_api_test',
  user: 'turentu_api_tester',
  password,
  ssl: false,
  max: 2,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000
 });

 let db;
 let transactionStarted = false;

 const suffix = randomUUID();
 const HOST = `test-${suffix}.example.org`;
 const OTHER = `other-${suffix}.example.org`;
 const URL = `https://${HOST}/eventi/#comune-8`;

 let sourceId;

 try {

  db = await pool.connect();

  const { rows: [identity] } = await db.query(`
   SELECT
    current_database() AS database,
    current_user AS username,
    host(inet_server_addr()) AS address
  `);

  assert.equal(identity.database, 'turentu_api_test');
  assert.equal(identity.username, 'turentu_api_tester');
  assert.equal(identity.address, '127.0.0.1');

  await db.query('BEGIN');
  transactionStarted = true;

  const authorization = createDynamicSourceAuthorization({
   db,
   allowedHosts: [HOST, OTHER]
  });

  await t.test('rejects unregistered source', async () => {
   const result = await authorization.authorize(URL);
   assert.equal(result.status, 'SOURCE_NOT_REGISTERED');
   assert.equal(result.authorized, false);
  });

  await t.test('creates source with independent disabled permissions', async () => {

   const { rows: [source] } = await db.query(`
    INSERT INTO public.event_image_sources (
     nome,
     dominio,
     discovery_abilitata,
     estrazione_eventi_abilitata,
     estrazione_immagini_abilitata,
     download_abilitato
    )
    VALUES ($1,$2,false,false,false,false)
    RETURNING id::text AS id
   `, ['Dynamic authorization test', HOST]);

   sourceId = source.id;
   assert.match(sourceId, /^[1-9][0-9]*$/);

  });

  await t.test('rejects disabled discovery permission', async () => {
   const result = await authorization.authorize(URL);
   assert.equal(result.status, 'SOURCE_DISABLED');
   assert.equal(result.authorized, false);
  });

  await t.test('authorizes discovery without granting other permissions', async () => {

   await db.query(`
    UPDATE public.event_image_sources
    SET discovery_abilitata = true
    WHERE id = $1
   `, [sourceId]);

   const result = await authorization.authorize(URL);

   assert.equal(result.status, 'AUTHORIZED');
   assert.equal(result.authorized, true);
   assert.equal(result.sourceId, sourceId);
   assert.equal(result.navigationUrl, URL);

   const { rows: [permissions] } = await db.query(`
    SELECT
     discovery_abilitata,
     estrazione_eventi_abilitata,
     estrazione_immagini_abilitata,
     download_abilitato
    FROM public.event_image_sources
    WHERE id = $1
   `, [sourceId]);

   assert.equal(permissions.discovery_abilitata, true);
   assert.equal(permissions.estrazione_eventi_abilitata, false);
   assert.equal(permissions.estrazione_immagini_abilitata, false);
   assert.equal(permissions.download_abilitato, false);

  });
  await t.test('authorizes event extraction independently', async () => {

   const eventAuthorization = createDynamicSourceAuthorization({
    db,
    allowedHosts: [HOST],
    permission: 'estrazione_eventi_abilitata'
   });

   const result = await eventAuthorization.authorize(URL);

   assert.equal(result.status, 'SOURCE_DISABLED');
   assert.equal(result.authorized, false);

   await db.query(`
    UPDATE public.event_image_sources
    SET estrazione_eventi_abilitata = true
    WHERE id = $1
   `, [sourceId]);

   const authorized = await eventAuthorization.authorize(URL);

   assert.equal(authorized.status, 'AUTHORIZED');
   assert.equal(authorized.authorized, true);

   const { rows: [permissions] } = await db.query(`
    SELECT
     discovery_abilitata,
     estrazione_eventi_abilitata,
     estrazione_immagini_abilitata
    FROM public.event_image_sources
    WHERE id = $1
   `, [sourceId]);

   assert.equal(permissions.discovery_abilitata, true);
   assert.equal(permissions.estrazione_eventi_abilitata, true);
   assert.equal(permissions.estrazione_immagini_abilitata, false);

  });

  await t.test('authorizes image extraction independently', async () => {

   const imageAuthorization = createDynamicSourceAuthorization({
    db,
    allowedHosts: [HOST],
    permission: 'estrazione_immagini_abilitata'
   });

   const result = await imageAuthorization.authorize(URL);

   assert.equal(result.status, 'SOURCE_DISABLED');
   assert.equal(result.authorized, false);

await db.query(`
    UPDATE public.event_image_sources
    SET
     estrazione_eventi_abilitata = false,
     estrazione_immagini_abilitata = true
    WHERE id = $1
   `, [sourceId]);

   const authorized = await imageAuthorization.authorize(URL);

   assert.equal(authorized.status, 'AUTHORIZED');
   assert.equal(authorized.authorized, true);

   const { rows: [permissions] } = await db.query(`
    SELECT
     discovery_abilitata,
     estrazione_eventi_abilitata,
     estrazione_immagini_abilitata
    FROM public.event_image_sources
    WHERE id = $1
   `, [sourceId]);

   assert.equal(permissions.discovery_abilitata, true);
assert.equal(permissions.estrazione_eventi_abilitata, false);
assert.equal(permissions.estrazione_immagini_abilitata, true);

  });
  await t.test('requires environmental allowlist', async () => {

   const restricted = createDynamicSourceAuthorization({
    db,
    allowedHosts: []
   });

   const result = await restricted.authorize(URL);

   assert.equal(result.status, 'URL_NOT_ALLOWED');
   assert.equal(result.authorized, false);

  });

  await t.test('preserves territorial identities', async () => {

   const first = await authorization.authorize(URL);

   const second = await authorization.authorize(
    URL.replace('comune-8', 'comune-7')
   );

   assert.equal(first.authorized, true);
   assert.equal(second.authorized, true);
   assert.equal(first.sourceId, second.sourceId);
   assert.notEqual(first.navigationUrl, second.navigationUrl);

  });

  await t.test('does not grant image download rights', async () => {

   const { rows: [source] } = await db.query(`
    SELECT download_abilitato
    FROM public.event_image_sources
    WHERE id = $1
   `, [sourceId]);

   assert.equal(source.download_abilitato, false);

   const result = await authorization.authorize(URL);

   assert.equal(result.authorized, true);
   assert.equal(Object.hasOwn(result, 'download_abilitato'), false);

  });

  await t.test('detects discovery authorization revocation', async () => {

   await db.query(`
    UPDATE public.event_image_sources
    SET discovery_abilitata = false
    WHERE id = $1
   `, [sourceId]);

   const result = await authorization.authorize(URL);

   assert.equal(result.status, 'SOURCE_DISABLED');

  });

  await t.test('detects discovery reactivation', async () => {

   await db.query(`
    UPDATE public.event_image_sources
    SET discovery_abilitata = true
    WHERE id = $1
   `, [sourceId]);

   const result = await authorization.authorize(URL);

   assert.equal(result.authorized, true);

  });

  await t.test('detects source domain change', async () => {

   await db.query(`
    UPDATE public.event_image_sources
    SET dominio = $1
    WHERE id = $2
   `, [OTHER, sourceId]);

   const oldResult = await authorization.authorize(URL);

   assert.equal(oldResult.status, 'SOURCE_NOT_REGISTERED');

   const newResult = await authorization.authorize(
    `https://${OTHER}/eventi/`
   );

   assert.equal(newResult.authorized, true);
   assert.equal(newResult.sourceId, sourceId);

  });

  await t.test('detects deleted source', async () => {

   await db.query(`
    DELETE FROM public.event_image_sources
    WHERE id = $1
   `, [sourceId]);

   const result = await authorization.authorize(
    `https://${OTHER}/eventi/`
   );

   assert.equal(result.status, 'SOURCE_NOT_REGISTERED');

  });

  await db.query('ROLLBACK');
  transactionStarted = false;

  await t.test('rollback leaves no test records', async () => {

   const { rows: [result] } = await db.query(`
    SELECT COUNT(*)::integer AS total
    FROM public.event_image_sources
    WHERE dominio = ANY($1::text[])
   `, [[HOST, OTHER]]);

   assert.equal(result.total, 0);

  });

 } finally {

  if (db) {

   try {
    if (transactionStarted) {
     await db.query('ROLLBACK');
    }
   } finally {
    db.release();
    await pool.end();
   }

  } else {
   await pool.end();
  }

 }

});