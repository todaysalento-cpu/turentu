
const NUMERIC_PARAMS = new Set([
 'app_code',
 'city_id',
 'municipality_id',
 'category_id',
 'province_id',
 'region_id'
]);

const TEXT_PARAMS = new Set([
 'city',
 'municipality',
 'province',
 'region',
 'category',
 'type'
]);

const DATE_PARAMS = new Set([
 'start_date',
 'end_date',
 'date_from',
 'date_to',
 'from_date',
 'to_date'
]);

const LANGUAGE_PARAMS = new Set([
 'lang',
 'language',
 'locale'
]);

const PAGE_PARAMS = new Set([
 'page',
 'page_number',
 'pageNumber'
]);

const OFFSET_PARAMS = new Set([
 'offset',
 'skip',
 'start'
]);

const SIZE_PARAMS = new Set([
 'limit',
 'per_page',
 'page_size',
 'pageSize',
 'take'
]);

const CURSOR_PARAMS = new Set([
 'cursor',
 'page_token',
 'pageToken'
]);

const TRANSIENT_PARAMS = new Set([
 ...PAGE_PARAMS,
 ...OFFSET_PARAMS,
 ...CURSOR_PARAMS
]);

const SENSITIVE_PATTERN =
 /auth|login|token|secret|password|credential|api[_-]?key|session|analytics|tracking|telemetry|advertising|signature|email|user/i;

function validDate(value) {
 if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
  return false;
 }

 const date = new Date(
  value + 'T00:00:00Z'
 );

 return Number.isFinite(date.getTime()) &&
  date.toISOString().slice(0, 10) === value;
}

export function isTransientApiParam(key) {
 return TRANSIENT_PARAMS.has(key);
}

export function isCursorApiParam(key) {
 return CURSOR_PARAMS.has(key);
}

export function validateApiParam(
 key,
 value,
 { allowCursor = false } = {}
) {
 if (
  typeof key !== 'string' ||
  typeof value !== 'string' ||
  value.length > 256
 ) return false;

 // Explicit exception for known pagination cursors.
 // These values must never be persisted.

 if (CURSOR_PARAMS.has(key)) {
  return allowCursor &&
   /^[a-zA-Z0-9._~=-]{1,256}$/.test(value);
 }

 if (SENSITIVE_PATTERN.test(key)) {
  return false;
 }

 if (NUMERIC_PARAMS.has(key)) {
  return /^\d{1,12}$/.test(value);
 }

 if (TEXT_PARAMS.has(key)) {
  return /^[\p{L}\p{N}][\p{L}\p{N} _'-]{0,79}$/u
   .test(value);
 }

 if (DATE_PARAMS.has(key)) {
  return validDate(value);
 }

 if (LANGUAGE_PARAMS.has(key)) {
  return /^[a-z]{2,3}(?:[-_][a-zA-Z]{2,4})?$/
   .test(value);
 }

 if (
  PAGE_PARAMS.has(key) ||
  OFFSET_PARAMS.has(key) ||
  SIZE_PARAMS.has(key)
 ) {
  if (!/^\d{1,9}$/.test(value)) {
   return false;
  }

  const number = Number(value);

  if (SIZE_PARAMS.has(key)) {
   return number >= 1 && number <= 1000;
  }

  return number >= 0;
 }

 return false;
}

export function validateApiUrl(
 raw,
 {
  allowedHosts,
  allowCursor = false
 } = {}
) {
 let url;

 try {
  url = new URL(raw);
 } catch {
  throw new Error('API_PROFILE_URL_INVALID');
 }

 if (
  url.protocol !== 'https:' ||
  url.username ||
  url.password ||
  url.port ||
  url.hash ||
  url.href.length > 2048 ||
  !/^\/[a-zA-Z0-9_./-]+$/.test(url.pathname) ||
  SENSITIVE_PATTERN.test(url.pathname)
 ) {
  throw new Error('API_PROFILE_URL_INVALID');
 }

 if (allowedHosts !== undefined) {
  if (
   !Array.isArray(allowedHosts) ||
   !allowedHosts.some(
    host => typeof host === 'string' &&
     host.toLowerCase() === url.hostname
   )
  ) {
   throw new Error('API_PROFILE_URL_INVALID');
  }
 }

 const seen = new Set();
 const persistent = [];
 const observed = [];

 for (const [key, value] of url.searchParams) {
  if (
   seen.has(key) ||
   seen.size >= 24 ||
   !validateApiParam(
    key,
    value,
    { allowCursor }
   )
  ) {
   throw new Error('API_PROFILE_PARAMS_INVALID');
  }

  seen.add(key);

  // Never retain opaque cursor values.

  if (!CURSOR_PARAMS.has(key)) {
   observed.push([key, value]);
  }

  if (!TRANSIENT_PARAMS.has(key)) {
   persistent.push([key, value]);
  }
 }

 const endpointUrl = url.origin + url.pathname;

 const queryParams = Object.fromEntries(
  persistent.sort(
   ([a], [b]) => a.localeCompare(b)
  )
 );

 const safeUrl = new URL(endpointUrl);

 for (const [key, value] of observed) {
  safeUrl.searchParams.set(key, value);
 }

 const profileUrl = new URL(endpointUrl);

 for (
  const [key, value] of
  Object.entries(queryParams)
 ) {
  profileUrl.searchParams.set(key, value);
 }

 return {
  endpointUrl,
  safeUrl: safeUrl.href,
  profileUrl: profileUrl.href,
  queryParams,
  parameters: observed.map(
   ([key]) => key
  ).sort()
 };
}
