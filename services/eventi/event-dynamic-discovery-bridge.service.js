
import { createHash } from 'node:crypto';

import {
 createDynamicRenderQueue
} from './event-dynamic-render-queue.service.js';

import {
 normalizeDynamicRenderUrl
} from './event-dynamic-url.service.js';

const MAX_HTML_BYTES = 2097152;
const DEFAULT_TIMEOUT_MS = 2000;

function jobIdentity(url) {
 return createHash('sha256')
  .update(url)
  .digest('hex');
}

export function createDynamicDiscoveryBridge({
 redis = null,
 enabled = false,
 allowedHosts = [],
 prefix = 'turentu:event-render:v1',
 timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {

 if (
  !Number.isInteger(timeoutMs) ||
  timeoutMs < 100 ||
  timeoutMs > 10000
 ) {
  throw new Error('RENDER_TIMEOUT_CONFIG_INVALID');
 }

 const hosts = new Set(
  Array.from(allowedHosts)
   .filter(host => typeof host === 'string')
   .map(host => host.trim().toLowerCase())
   .filter(Boolean)
 );

 function availability() {

  if (!enabled) {
   return 'DISABLED';
  }

  if (!redis || !redis.isReady) {
   return 'UNAVAILABLE';
  }

  return 'READY';

 }

 function validateSource(value) {

  const url = normalizeDynamicRenderUrl(
   value,
   { preserveFragment: true }
  );

  const hostname = new URL(url).hostname;

  if (!hosts.has(hostname)) {
   throw new Error('RENDER_DOMAIN_NOT_APPROVED');
  }

  return url;

 }

 function result(status, extra = {}) {
  return {
   status,
   jobId: null,
   html: null,
   apiCandidates: [],
   ...extra
  };
 }

 function normalizeJob(job, expectedUrl) {

  if (!job) {
   return result('NOT_FOUND');
  }

  const expectedId = jobIdentity(expectedUrl);

  if (
   job.url !== expectedUrl ||
   job.id !== expectedId
  ) {
   return result('INVALID_JOB');
  }

  const jobId = job.id;

  switch (job.state) {

   case 'PENDING':
    return result('PENDING', { jobId });

   case 'RUNNING':
    return result('RUNNING', { jobId });

   case 'FAILED':
    return result('FAILED', { jobId });

   case 'COMPLETED':

    if (
     typeof job.html !== 'string' ||
     Buffer.byteLength(job.html) > MAX_HTML_BYTES
    ) {
     return result('INVALID_JOB', { jobId });
    }

    return result('COMPLETED', {
     jobId,
     html: job.html,
     apiCandidates: Array.isArray(job.apiCandidates)
      ? job.apiCandidates
      : []
    });

   default:
    return result('INVALID_JOB');

  }

 }

 async function execute(operation) {

  const controller = new AbortController();

  let timer;

  try {

   const client =
    typeof redis.withCommandOptions === 'function'
     ? redis.withCommandOptions({
        abortSignal: controller.signal
       })
     : redis;

   const queue = createDynamicRenderQueue(
    client,
    {
     enabled,
     prefix
    }
   );

   const deadline = new Promise((_, reject) => {

    timer = setTimeout(() => {

     controller.abort();

     reject(new Error('RENDER_REDIS_TIMEOUT'));

    }, timeoutMs);

   });

   return await Promise.race([
    Promise.resolve().then(() => operation(queue)),
    deadline
   ]);

  } catch (error) {

   if (controller.signal.aborted) {
    throw new Error('RENDER_REDIS_TIMEOUT');
   }

   throw error;

  } finally {

   clearTimeout(timer);

  }

 }

 function errorResult(error) {

  const message = String(error?.message ?? '');

  if (message.includes('RENDER_REDIS_TIMEOUT')) {
   return result('TIMEOUT');
  }

  if (message.includes('RENDER_QUEUE_FULL')) {
   return result('QUEUE_FULL');
  }

  return result('UNAVAILABLE');

 }

 return {

  availability,

  async request(value) {

   const state = availability();

   if (state !== 'READY') {
    return result(state);
   }

   let url;

   try {
    url = validateSource(value);
   } catch {
    return result('REJECTED');
   }

   try {

    const job = await execute(queue =>
     queue.enqueue(url, {
      preserveFragment: true
     })
    );

    return normalizeJob(job, url);

   } catch (error) {

    return errorResult(error);

   }

  },

  async get(jobId, value) {

   const state = availability();

   if (state !== 'READY') {
    return result(state);
   }

   if (
    typeof jobId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(jobId)
   ) {
    return result('REJECTED');
   }

   let url;

   try {
    url = validateSource(value);
   } catch {
    return result('REJECTED');
   }

   if (jobId !== jobIdentity(url)) {
    return result('INVALID_JOB');
   }

   try {

    const job = await execute(queue =>
     queue.get(jobId)
    );

    return normalizeJob(job, url);

   } catch (error) {

    return errorResult(error);

   }

  }

 };

}
