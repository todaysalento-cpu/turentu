
const MODES = new Set([
 'page', 'offset', 'cursor', 'single'
]);

const BLOCKED_KEYS = new Set([
 '__proto__', 'constructor', 'prototype'
]);

const PARAMS = {
 page: new Set(['page', 'page_number', 'pageNumber']),
 offset: new Set(['offset', 'skip', 'start']),
 cursor: new Set(['cursor', 'page_token', 'pageToken']),
 size: new Set(['limit', 'per_page', 'page_size', 'pageSize', 'take'])
};

function validatePath(path) {
 if (path === null || path === undefined) {
  return null;
 }

 if (
  !Array.isArray(path) ||
  !path.length ||
  path.length > 12 ||
  path.some(key =>
   typeof key !== 'string' ||
   !/^[a-zA-Z0-9_-]{1,80}$/.test(key) ||
   BLOCKED_KEYS.has(key)
  )
 ) {
  throw new Error('INVALID_PAGINATION_PATH');
 }

 return [...path];
}

function integer(value, min, max) {
 if (
  !Number.isSafeInteger(value) ||
  value < min ||
  value > max
 ) {
  throw new Error('INVALID_PAGINATION_NUMBER');
 }

 return value;
}

function parameter(value, allowed) {
 if (!allowed.has(value)) {
  throw new Error('INVALID_PAGINATION_PARAM');
 }

 return value;
}

export function normalizePaginationConfig(config = {}) {
 if (
  !config ||
  typeof config !== 'object' ||
  Array.isArray(config)
 ) {
  throw new Error('INVALID_PAGINATION_CONFIG');
 }

 const mode = config.mode ?? 'page';

 if (!MODES.has(mode)) {
  throw new Error('INVALID_PAGINATION_MODE');
 }

 const result = {
  mode,

  totalPath: validatePath(
   config.totalPath === undefined
    ? ['meta', 'total']
    : config.totalPath
  )
 };

 if (mode === 'single') {
  return result;
 }

 if (mode === 'page') {
  result.param = parameter(
   config.param ?? 'page',
   PARAMS.page
  );

  result.firstPage = integer(
   config.firstPage ?? 1, 0, 1
  );

  result.currentPagePath = validatePath(
   config.currentPagePath === undefined
    ? ['meta', 'current_page']
    : config.currentPagePath
  );

  result.lastPagePath = validatePath(
   config.lastPagePath === undefined
    ? ['meta', 'last_page']
    : config.lastPagePath
  );
 }

 if (mode === 'offset') {
  result.param = parameter(
   config.param ?? 'offset',
   PARAMS.offset
  );

  result.firstOffset = integer(
   config.firstOffset ?? 0,
   0,
   1000000
  );
 }

 if (mode === 'cursor') {
  result.param = parameter(
   config.param ?? 'cursor',
   PARAMS.cursor
  );

  result.nextCursorPath = validatePath(
   config.nextCursorPath
  );

  if (!result.nextCursorPath) {
   throw new Error('CURSOR_PATH_REQUIRED');
  }
 }

 if (
  mode === 'offset' ||
  config.pageSize !== undefined
 ) {
  result.pageSize = integer(
   config.pageSize ?? 20,
   1,
   1000
  );

  result.sizeParam = parameter(
   config.sizeParam ?? 'limit',
   PARAMS.size
  );
 }

 result.hasMorePath = validatePath(
  config.hasMorePath
 );

 return result;
}

export function validatePaginationCursor(value) {
 if (value === null || value === undefined || value === '') {
  return null;
 }

 if (
  typeof value !== 'string' ||
  !/^[a-zA-Z0-9._~=-]{1,256}$/.test(value)
 ) {
  throw new Error('INVALID_PAGINATION_CURSOR');
 }

 return value;
}
