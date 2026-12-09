import {
 validateApiUrl
} from './event-api-url-validation.service.js';

import {
 detectEventArray
} from './event-api-schema.service.js';

import {
 mapApiEvent,
 mapConfiguredApiEvent,
 readApiField
} from './event-api-mapping.service.js';

import {
 inferImageMapping,
 extractMappedImages
} from './event-api-image-mapping.service.js';

import {
 normalizePaginationConfig,
 validatePaginationCursor
} from './event-api-pagination-config.service.js';

import {
 validateFieldMapping,
 validateImageMapping
} from './event-api-metadata-validation.service.js';

// V3.4.4D.2D.4E.6
// Universal Pagination Engine
// Shared URL validation and pagination parameter protection.

const PAGINATION_POSITION_PARAMS = new Set([
 'page',
 'page_number',
 'pageNumber',
 'offset',
 'skip',
 'start',
 'cursor',
 'page_token',
 'pageToken'
]);

const PAGINATION_SIZE_PARAMS = new Set([
 'limit',
 'per_page',
 'page_size',
 'pageSize',
 'take'
]);

function validatePaginationParameters(url, config) {
 const positions = [];
 const sizes = [];

 for (const key of url.searchParams.keys()) {
  if (PAGINATION_POSITION_PARAMS.has(key)) {
   positions.push(key);
  }

  if (PAGINATION_SIZE_PARAMS.has(key)) {
   sizes.push(key);
  }
 }

 if (
  positions.length > 1 ||
  sizes.length > 1
 ) {
  throw new Error('PAGINATION_PARAM_CONFLICT');
 }

 if (
  positions.length &&
  (
   config.mode === 'single' ||
   positions[0] !== config.param
  )
 ) {
  throw new Error('PAGINATION_PARAM_CONFLICT');
 }

 if (
  sizes.length &&
  config.sizeParam !== undefined &&
  sizes[0] !== config.sizeParam
 ) {
  throw new Error('PAGINATION_PARAM_CONFLICT');
 }
}

// Transport must enforce DNS, robots, redirects,
// rate limits and response limits.

export async function extractApiPages({
 url,
 fetchJson,
 detailUrl,
 paginationConfig,
 fieldMapping,
 imageMapping,
 maxPages = 40,
 maxDetails = 40,
 maxRecords = 1000
}) {
 const base = new URL(url);

 if (
  base.protocol !== 'https:' ||
  base.username ||
  base.password ||
  base.port ||
  base.hash
 ) {
  throw new Error('INVALID_API_URL');
 }

 if (typeof fetchJson !== 'function') {
  throw new Error('TRANSPORT_REQUIRED');
 }

 for (const [n, cap] of [
  [maxPages, 40],
  [maxDetails, 100],
  [maxRecords, 1000]
 ]) {
  if (!Number.isInteger(n) || n < 0 || n > cap) {
   throw new Error('INVALID_LIMIT');
  }
 }

 if (!maxPages || !maxRecords) {
  throw new Error('INVALID_LIMIT');
 }

 const config = normalizePaginationConfig(
  paginationConfig
 );

 // Validate the initial API URL.
 // Initial cursor values are not accepted.

 validateApiUrl(url, {
  allowCursor: false
 });

 validatePaginationParameters(
  base,
  config
 );

 const events = [];
 const seen = new Set();
 const seenRequests = new Set();
 const warnings = new Set();

 let pages = 0;
 let details = 0;
 let total = null;
 let complete = false;
 let stopped = false;
 let integrityError = false;

 let position = config.mode === 'offset'
  ? config.firstOffset
  : config.firstPage;

 let cursor = null;

 let activeFieldMapping = fieldMapping == null
  ? null
  : validateFieldMapping(fieldMapping);
 let activeImageMapping = imageMapping == null
  ? null
  : validateImageMapping(imageMapping);

 function getRecords(body) {
  if (!activeFieldMapping) return null;

  const path = activeFieldMapping.arrayPath;

  if (!Array.isArray(path)) return null;

  const records = path.length === 0
   ? body
   : readApiField(body, path);

  return Array.isArray(records)
   ? records
   : null;
 }

 function mapRecord(raw) {
  const event = activeFieldMapping
   ? mapConfiguredApiEvent(
      raw,
      activeFieldMapping
     )
   : mapApiEvent(raw);

  if (!event) return null;

  event.imageCandidates = [...new Set([
   ...event.imageCandidates,
   ...extractMappedImages(
    raw,
    activeImageMapping
   )
  ])].slice(0, 30);

  return event;
 }

 function warn(code) {
  warnings.add(code);
 }

 function finish() {
  complete = !integrityError &&
   (total === null || events.length === total);

  if (!complete) {
   warn('INCOMPLETE_RECORDS');
  }
 }

 async function read(u) {
  if (
   u.origin !== base.origin ||
   u.username ||
   u.password ||
   u.hash
  ) {
   throw new Error('UNAPPROVED_API_ORIGIN');
  }

  const r = await fetchJson(u.href);

  if (r?.status === 429) {
   stopped = true;
   warn('RATE_LIMIT');
   return null;
  }

  if (
   r?.status !== 200 ||
   !r.body ||
   typeof r.body !== 'object'
  ) {
   warn('HTTP_OR_JSON_ERROR');
   return null;
  }

  return r.body;
 }

 for (
  let iteration = 0;
  iteration < maxPages;
  iteration++
 ) {
  const u = new URL(base);

  // PAGE and OFFSET request parameters.

  if (
   config.mode === 'page' ||
   config.mode === 'offset'
  ) {
   u.searchParams.set(
    config.param,
    String(position)
   );
  }

  // CURSOR request parameters.

  if (config.mode === 'cursor') {
   u.searchParams.delete(config.param);

   if (cursor !== null) {
    u.searchParams.set(
     config.param,
     cursor
    );
   }
  }

  // Optional page size.

  if (config.pageSize !== undefined) {
   u.searchParams.set(
    config.sizeParam,
    String(config.pageSize)
   );
  }

  // Validate every generated pagination request.
  // Cursors are allowed only during cursor pagination.

  validateApiUrl(u.href, {
   allowedHosts: [base.hostname],
   allowCursor: config.mode === 'cursor'
  });

  validatePaginationParameters(
   u,
   config
  );

  // Prevent repeated requests.

  if (seenRequests.has(u.href)) {
   warn('REPEATED_REQUEST');
   break;
  }

  seenRequests.add(u.href);

  const body = await read(u);

  if (!body) break;

  pages++;

  // Validate the reported total.

  const reportedTotal = readApiField(
   body,
   config.totalPath
  );

  if (reportedTotal !== undefined) {
   if (
    !Number.isSafeInteger(reportedTotal) ||
    reportedTotal < 0
   ) {
    warn('INVALID_TOTAL');
    break;
   }

   if (
    total !== null &&
    total !== reportedTotal
   ) {
    warn('TOTAL_CHANGED');
    break;
   }

   total = reportedTotal;
  }

  // Validate the current page.

  if (config.mode === 'page') {
   const current = readApiField(
    body,
    config.currentPagePath
   );

   if (
    current != null &&
    current !== position
   ) {
    warn('PAGE_MISMATCH');
    break;
   }
  }

  // Resolve event records using a stable mapping.

  let records;

  if (activeFieldMapping) {
   records = getRecords(body);
  } else {
   const found = detectEventArray(body);

   if (found) {
    activeFieldMapping = validateFieldMapping(
     found.fieldMapping,
     found.path
    );
    records = found.records;
   } else if (
    total === 0 &&
    events.length === 0 &&
    (
     (
      Array.isArray(body.data) &&
      !body.data.length
     ) ||
     (
      Array.isArray(body) &&
      !body.length
     )
    )
   ) {
    finish();
    break;
   }
  }

  if (!Array.isArray(records)) {
   warn('NO_EVENT_ARRAY');
   break;
  }

  if (!records.length) {
   const terminalFlag = readApiField(
    body,
    config.hasMorePath
   );

   if (
    terminalFlag !== undefined &&
    typeof terminalFlag !== 'boolean'
   ) {
    warn('INVALID_CONTINUATION_FLAG');
   } else if (terminalFlag === true) {
    warn('PAGINATION_CONFLICT');
   } else if (
    (total === 0 && events.length === 0) ||
    (config.mode === 'offset' && terminalFlag === false)
   ) {
    finish();
   } else {
    warn('EMPTY_PAGE');
   }

   break;
  }

  // Infer image paths once and reuse them.

  if (!activeImageMapping) {
   activeImageMapping = validateImageMapping(
    inferImageMapping(records.slice(0, 30))
   );
  }

  let added = 0;
  let truncated = false;

  // Map and validate event records.

  for (const raw of records) {
   const e = mapRecord(raw);

   if (!e) {
    warn('INVALID_RECORD');
    integrityError = true;
    continue;
   }

   if (e.externalId === null) {
    warn('MISSING_ID');
    integrityError = true;
    continue;
   }

   // E.2: duplicates invalidate extraction integrity.

   if (seen.has(e.externalId)) {
    warn('DUPLICATE_RECORD');
    integrityError = true;
    continue;
   }

   if (events.length >= maxRecords) {
    warn('RECORD_LIMIT');
    truncated = true;
    break;
   }

   seen.add(e.externalId);
   events.push(e);
   added++;
  }

  if (truncated) break;

  if (
   total !== null &&
   events.length > total
  ) {
   warn('TOTAL_MISMATCH');
   break;
  }

  // SINGLE mode.

  if (config.mode === 'single') {
   finish();
   break;
  }

  // Detect fully repeated pages.

  if (!added) {
   warn('REPEATED_PAGE');
   break;
  }

  const hasMore = readApiField(
   body,
   config.hasMorePath
  );

  if (
   hasMore !== undefined &&
   typeof hasMore !== 'boolean'
  ) {
   warn('INVALID_CONTINUATION_FLAG');
   break;
  }

  // PAGE pagination.

  if (config.mode === 'page') {
   const last = readApiField(
    body,
    config.lastPagePath
   );

   if (
    last !== undefined &&
    (
     !Number.isSafeInteger(last) ||
     last < position
    )
   ) {
    warn('INVALID_LAST_PAGE');
    break;
   }

   if (
    (hasMore === true && last === position) ||
    (hasMore === false && last > position)
   ) {
    warn('PAGINATION_CONFLICT');
    break;
   }

   if (
    hasMore === false ||
    last === position
   ) {
    finish();
    break;
   }

   if (
    last === undefined &&
    hasMore === undefined
   ) {
    warn('UNKNOWN_PAGINATION');
    break;
   }

   position++;
  }

  // OFFSET pagination.

  if (config.mode === 'offset') {
   if (
    hasMore === true &&
    total !== null &&
    events.length === total
   ) {
    warn('PAGINATION_CONFLICT');
    break;
   }

   if (
    hasMore === false ||
    (
     total !== null &&
     events.length === total
    )
   ) {
    finish();
    break;
   }

   if (
    total === null &&
    hasMore === undefined
   ) {
    warn('UNKNOWN_PAGINATION');
    break;
   }

   // Offset counts raw records consumed, not unique mapped events.
   position += records.length;
  }

  // CURSOR pagination.

  if (config.mode === 'cursor') {
   const rawCursor = readApiField(
    body,
    config.nextCursorPath
   );

   if (rawCursor === undefined) {
    warn('MISSING_CURSOR');
    break;
   }

   let next;

   try {
    next = validatePaginationCursor(
     rawCursor
    );
   } catch {
    warn('INVALID_CURSOR');
    break;
   }

   if (
    (next === null && hasMore === true) ||
    (next !== null && hasMore === false)
   ) {
    warn('PAGINATION_CONFLICT');
    break;
   }

   if (next === null) {
    finish();
    break;
   }

   if (next === cursor) {
    warn('REPEATED_CURSOR');
    break;
   }

   cursor = next;
  }

  if (events.length >= maxRecords) {
   warn('RECORD_LIMIT');
   break;
  }
 }

 if (!complete && pages >= maxPages) {
  warn('PAGE_LIMIT');
 }

 // Optional detail enrichment.
 // Legacy detail mapping is preserved.

 if (detailUrl && !stopped) {
  for (
   const e of events.slice(0, maxDetails)
  ) {
   const u = new URL(
    detailUrl(
     e.externalId,
     base.href
    )
   );

   if (u.origin !== base.origin) {
    throw new Error('UNAPPROVED_API_ORIGIN');
   }

   const detail = validateApiUrl(u.href, {
    allowedHosts: [base.hostname],
    allowCursor: false
   });

   const initial = validateApiUrl(base.href, {
    allowCursor: false
   });

   for (const [key, value] of Object.entries(initial.queryParams)) {
    if (detail.queryParams[key] !== value) {
     throw new Error('DETAIL_FILTER_MISMATCH');
    }
   }

   const body = await read(u);

   if (stopped) break;
   if (!body) continue;

   const raw = body.data ?? body;

   if (String(raw.id) !== e.externalId) {
    warn('DETAIL_ID_MISMATCH');
    continue;
   }

   const d = mapApiEvent(raw);

   if (!d) continue;

   e.descriptionHtml =
    d.descriptionHtml ??
    e.descriptionHtml;

   e.imageCandidates = [...new Set([
    ...e.imageCandidates,
    ...d.imageCandidates
   ])].slice(0, 30);

   details++;
  }
 }

 return {
  events,
  pages,
  details,
  total,
  complete,

  fieldMapping: activeFieldMapping,

  imageMapping: activeImageMapping,

  paginationConfig: config,

  warnings: [...warnings]
 };
}