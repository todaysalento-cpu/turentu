import {
 createHash,
 randomUUID
} from 'node:crypto';

import {
 validateApiUrl
} from './event-api-url-validation.service.js';

import {
 validateDiscoveryMetadata
} from './event-api-metadata-validation.service.js';

import {
 normalizeDynamicRenderUrl
} from './event-dynamic-url.service.js';

// One bounded Redis hash.
// Lua serializes all transitions.
// Compatible with Redis 5.
//
// Advanced metadata is stored as a JSON string
// to preserve empty arrays across Lua cjson.

const SCRIPT = `
local key=KEYS[1]
local op,id,token,payload=ARGV[1],ARGV[2],ARGV[3],ARGV[4]

local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)

local rows=redis.call('HGETALL',key)
local jobs={}
local count=0
local bytes=0

local function save(j)
 redis.call('HSET',key,j.id,cjson.encode(j))
end

for i=1,#rows,2 do

 local j=cjson.decode(rows[i+1])

 if j.expires<=now then

  redis.call('HDEL',key,j.id)

 else

  if j.state=='RUNNING' and j.lease<=now then
   j.state=j.attempts>=2 and 'FAILED' or 'PENDING'
   j.token=nil
   save(j)
  end

  jobs[j.id]=j
  count=count+1

  if j.html then
   bytes=bytes+#j.html
  end

  if j.apiCandidatesJson then
   bytes=bytes+#j.apiCandidatesJson
  elseif j.apiCandidates then
   bytes=bytes+#cjson.encode(j.apiCandidates)
  end

 end
end

local j=jobs[id]
local candidates=ARGV[5] or ""

if op=='enqueue' then

 if j then
  return cjson.encode(j)
 end

 if count>=100 then
  return redis.error_reply('RENDER_QUEUE_FULL')
 end

 j={
  id=id,
  url=payload,
  state='PENDING',
  attempts=0,
  created=now,
  expires=now+86400000
 }

 save(j)

elseif op=='claim' then

 j=nil

 for _,v in pairs(jobs) do

  if v.state=='RUNNING' then
   return 'null'
  end

  if v.state=='PENDING' and
   (not j or v.created<j.created) then
   j=v
  end

 end

 if j then
  j.state='RUNNING'
  j.attempts=j.attempts+1
  j.token=token
  j.lease=now+60000
  save(j)
 end

elseif op=='heartbeat' or
 op=='complete' or op=='fail' then

 if not j or
  j.state~='RUNNING' or
  j.token~=token then

  return redis.error_reply('RENDER_LEASE_LOST')

 end

 if op=='heartbeat' then

  j.lease=now+60000

 elseif op=='complete' then

  if #payload>2097152 or
   bytes+#payload+#candidates>16777216 or
   #candidates>65536 then

   return redis.error_reply('RENDER_CACHE_FULL')

  end

  j.state='COMPLETED'
  j.html=payload

  j.apiCandidates=nil
  j.apiCandidatesJson=nil

  if candidates~='' then
   j.apiCandidatesJson=candidates
  end

  j.expires=now+1800000
  j.token=nil

 else

  j.state=j.attempts>=2 and 'FAILED' or 'PENDING'
  j.token=nil

 end

 save(j)

end

redis.call('PEXPIRE',key,86400000)

if j then
 return cjson.encode(j)
end

return 'null'
`;

function isEmptyObject(value) {
 return value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === 0;
}

// Recover empty arrays from legacy Lua records.

function normalizeLegacyCandidates(values) {
 if (isEmptyObject(values)) {
  return [];
 }

 if (!Array.isArray(values)) {
  throw new Error('RENDER_CANDIDATES_INVALID');
 }

 return values.map(value => {
  if (
   !value ||
   typeof value !== 'object' ||
   Array.isArray(value)
  ) {
   throw new Error('RENDER_CANDIDATES_INVALID');
  }

  return {
   ...value,

   path: isEmptyObject(value.path)
    ? []
    : value.path
  };
 });
}

// Restore the public job representation.
// Validate metadata again when reading Redis.

export function decodeRenderJob(raw) {
 const job = JSON.parse(raw);

 if (job === null) {
  return null;
 }

 if (
  typeof job !== 'object' ||
  Array.isArray(job)
 ) {
  throw new Error('RENDER_JOB_INVALID');
 }

 if (job.apiCandidatesJson !== undefined) {

  if (
   typeof job.apiCandidatesJson !== 'string' ||
   Buffer.byteLength(job.apiCandidatesJson) > 65536
  ) {
   throw new Error('RENDER_CANDIDATES_INVALID');
  }

  const candidates = JSON.parse(
   job.apiCandidatesJson
  );

  job.apiCandidates = JSON.parse(
   serializeCandidates(candidates)
  );

  delete job.apiCandidatesJson;

 } else if (job.apiCandidates !== undefined) {

  const candidates = normalizeLegacyCandidates(
   job.apiCandidates
  );

  job.apiCandidates = JSON.parse(
   serializeCandidates(candidates)
  );

 }

 return job;
}

export function createDynamicRenderQueue(
 redis,
 {
  prefix = 'turentu:event-render:v1',
  enabled = false
 } = {}
) {

 const key = prefix + ':jobs';

 async function run(
  op,
  id = '',
  token = '',
  payload = '',
  candidates = ''
 ) {

  if (!enabled) {
   throw new Error('RENDER_QUEUE_DISABLED');
  }

  const raw = await redis.eval(
   SCRIPT,
   {
    keys: [key],
    arguments: [
     op,
     id,
     token,
     payload,
     candidates
    ]
   }
  );

  return decodeRenderJob(raw);
 }

 return {

  enqueue(raw, { preserveFragment = false } = {}) {

   const url = normalizeDynamicRenderUrl(
    raw,
    { preserveFragment }
   );

   return run(
    'enqueue',
    createHash('sha256')
     .update(url)
     .digest('hex'),
    '',
    url
   );

  },

  get: id => run('get', id),

  claim: () => run(
   'claim',
   '',
   randomUUID()
  ),

  heartbeat: (id, token) => run(
   'heartbeat',
   id,
   token
  ),

  complete: (
   id,
   token,
   html,
   apiCandidates
  ) => {

   if (
    typeof html !== 'string' ||
    Buffer.byteLength(html) > 2097152
   ) {
    throw new Error('RENDER_HTML_TOO_LARGE');
   }

   const candidates =
    apiCandidates === undefined ||
    (
     Array.isArray(apiCandidates) &&
     !apiCandidates.length
    )
     ? ''
     : serializeCandidates(apiCandidates);

   return run(
    'complete',
    id,
    token,
    html,
    candidates
   );

  },

  fail: (id, token) => run(
   'fail',
   id,
   token
  )

 };

}

// Persist only bounded, approval-required metadata.
// Never persist raw API response bodies or credentials.

export function serializeCandidates(values) {

 if (
  !Array.isArray(values) ||
  values.length > 30
 ) {
  throw new Error('RENDER_CANDIDATES_INVALID');
 }

 const safe = values.map(value => {

  if (
   !value ||
   typeof value !== 'object' ||
   Array.isArray(value)
  ) {
   throw new Error('RENDER_CANDIDATES_INVALID');
  }

  let validated;
  let metadata;

  try {

   validated = validateApiUrl(
    value.url,
    {
     allowCursor: false
    }
   );

   metadata = validateDiscoveryMetadata(
    value
   );

  } catch {

   throw new Error('RENDER_CANDIDATES_INVALID');

  }

  if (
   !Number.isInteger(value.sampleCount) ||
   value.sampleCount < 1 ||
   value.sampleCount > 30 ||
   ![
    value.score,
    value.imageCoverage
   ].every(
    x => Number.isFinite(x) &&
     x >= 0 &&
     x <= 1
   )
  ) {
   throw new Error('RENDER_CANDIDATES_INVALID');
  }

  return {

   url: validated.safeUrl,

   parameters: validated.parameters,

   sampleCount: value.sampleCount,

   score: value.score,

   imageCoverage: value.imageCoverage,

   ...metadata,

   requiresApproval: true

  };

 });

 const json = JSON.stringify(safe);

 if (Buffer.byteLength(json) > 65536) {
  throw new Error('RENDER_CANDIDATES_TOO_LARGE');
 }

 return json;

}