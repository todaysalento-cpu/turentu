
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 normalizePaginationConfig,
 validatePaginationCursor
} from '../services/eventi/event-api-pagination-config.service.js';

test('preserves legacy page pagination', () => {
 const c = normalizePaginationConfig();

 assert.equal(c.mode, 'page');
 assert.equal(c.param, 'page');
 assert.equal(c.firstPage, 1);
 assert.deepEqual(c.totalPath, ['meta', 'total']);
 assert.deepEqual(c.lastPagePath, ['meta', 'last_page']);
 assert.deepEqual(c.currentPagePath, ['meta', 'current_page']);
});

test('supports zero-based page pagination', () => {
 const c = normalizePaginationConfig({
  mode: 'page',
  firstPage: 0,
  param: 'pageNumber'
 });

 assert.equal(c.firstPage, 0);
 assert.equal(c.param, 'pageNumber');
});

test('supports custom nested metadata paths', () => {
 const c = normalizePaginationConfig({
  mode: 'page',
  totalPath: ['pagination', 'total'],
  lastPagePath: ['pagination', 'pages'],
  currentPagePath: ['pagination', 'current']
 });

 assert.deepEqual(c.totalPath, ['pagination', 'total']);
 assert.deepEqual(c.lastPagePath, ['pagination', 'pages']);
 assert.deepEqual(c.currentPagePath, ['pagination', 'current']);
});

test('supports offset pagination', () => {
 const c = normalizePaginationConfig({
  mode: 'offset',
  firstOffset: 0,
  pageSize: 50
 });

 assert.equal(c.param, 'offset');
 assert.equal(c.firstOffset, 0);
 assert.equal(c.pageSize, 50);
 assert.equal(c.sizeParam, 'limit');
});

test('supports custom offset parameters', () => {
 const c = normalizePaginationConfig({
  mode: 'offset',
  param: 'skip',
  sizeParam: 'take',
  pageSize: 25
 });

 assert.equal(c.param, 'skip');
 assert.equal(c.sizeParam, 'take');
 assert.equal(c.pageSize, 25);
});

test('supports cursor pagination', () => {
 const c = normalizePaginationConfig({
  mode: 'cursor',
  nextCursorPath: ['pagination', 'nextCursor']
 });

 assert.equal(c.param, 'cursor');
 assert.deepEqual(
  c.nextCursorPath,
  ['pagination', 'nextCursor']
 );
});

test('supports single response mode', () => {
 const c = normalizePaginationConfig({
  mode: 'single',
  totalPath: null
 });

 assert.equal(c.mode, 'single');
 assert.equal(c.totalPath, null);
 assert.equal(c.param, undefined);
});

test('supports explicit continuation flags', () => {
 const c = normalizePaginationConfig({
  mode: 'offset',
  hasMorePath: ['pagination', 'hasMore']
 });

 assert.deepEqual(
  c.hasMorePath,
  ['pagination', 'hasMore']
 );
});

test('rejects unsupported pagination modes', () => {
 for (const mode of ['unverified', 'url', 'redirect']) {
  assert.throws(
   () => normalizePaginationConfig({ mode }),
   /INVALID_PAGINATION_MODE/
  );
 }
});

test('rejects unsafe pagination parameters', () => {
 for (const param of ['token', 'password', 'api_key']) {
  assert.throws(
   () => normalizePaginationConfig({
    mode: 'page',
    param
   }),
   /INVALID_PAGINATION_PARAM/
  );
 }
});

test('rejects invalid page sizes', () => {
 for (const pageSize of [0, -1, 1001, 1.5, '20']) {
  assert.throws(
   () => normalizePaginationConfig({
    mode: 'offset',
    pageSize
   }),
   /INVALID_PAGINATION_NUMBER/
  );
 }
});

test('rejects invalid initial positions', () => {
 assert.throws(
  () => normalizePaginationConfig({
   mode: 'page',
   firstPage: -1
  }),
  /INVALID_PAGINATION_NUMBER/
 );

 assert.throws(
  () => normalizePaginationConfig({
   mode: 'offset',
   firstOffset: 1000001
  }),
  /INVALID_PAGINATION_NUMBER/
 );
});

test('rejects unsafe metadata paths', () => {
 for (const key of [
  '__proto__', 'constructor', 'prototype'
 ]) {
  assert.throws(
   () => normalizePaginationConfig({
    totalPath: [key, 'total']
   }),
   /INVALID_PAGINATION_PATH/
  );
 }
});

test('requires a cursor response path', () => {
 assert.throws(
  () => normalizePaginationConfig({
   mode: 'cursor'
  }),
  /CURSOR_PATH_REQUIRED/
 );
});

test('accepts valid continuation cursors', () => {
 for (const cursor of [
  'abc123',
  'abc_DEF-123',
  'abc.123=='
 ]) {
  assert.equal(
   validatePaginationCursor(cursor),
   cursor
  );
 }
});

test('rejects invalid continuation cursors', () => {
 for (const cursor of [
  'https://other.example/next',
  'abc&token=secret',
  'a'.repeat(257),
  123,
  {}
 ]) {
  assert.throws(
   () => validatePaginationCursor(cursor),
   /INVALID_PAGINATION_CURSOR/
  );
 }
});

test('handles exhausted cursor pagination', () => {
 for (const cursor of [null, undefined, '']) {
  assert.equal(
   validatePaginationCursor(cursor),
   null
  );
 }
});

test('rejects malformed configuration objects', () => {
 for (const config of [null, [], 'page', 123]) {
  assert.throws(
   () => normalizePaginationConfig(config),
   /INVALID_PAGINATION_CONFIG/
  );
 }
});
