
import { redisClient } from '../../redis.js';

import {
 createDynamicDiscoveryBridge
} from './event-dynamic-discovery-bridge.service.js';

import {
 normalizeDynamicRenderUrl
} from './event-dynamic-url.service.js';

function boundedInteger(value, fallback, min, max) {

 if (value === undefined || value === '') {
  return fallback;
 }

 const parsed = Number(value);

 return Number.isInteger(parsed) &&
  parsed >= min &&
  parsed <= max
   ? parsed
   : fallback;

}

export function createBackendDynamicDiscovery({
 redis = redisClient,
 env = process.env
} = {}) {

 const enabled =
  env.EVENT_DYNAMIC_RENDER_ENABLED === 'true';

 const allowedHosts = [
  ...new Set(
   String(
    env.EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS ?? ''
   )
    .split(',')
    .map(host => host.trim().toLowerCase())
    .filter(Boolean)
  )
 ];

 const timeoutMs = boundedInteger(
  env.EVENT_DYNAMIC_RENDER_TIMEOUT_MS,
  2000,
  100,
  10000
 );

 const maxJobs = boundedInteger(
  env.EVENT_DYNAMIC_RENDER_MAX_JOBS_PER_RUN,
  3,
  1,
  20
 );

 const bridge = createDynamicDiscoveryBridge({
  redis,
  enabled,
  allowedHosts,
  timeoutMs
 });

 const hosts = new Set(allowedHosts);

 const requests = new Map();

 function emptyResult(status) {

  return {
   status,
   jobId: null,
   html: null,
   apiCandidates: []
  };

 }

 function approvedUrl(value) {

  try {

   const url = normalizeDynamicRenderUrl(
    value,
    { preserveFragment: true }
   );

   return hosts.has(new URL(url).hostname)
    ? url
    : null;

  } catch {

   return null;

  }

 }

 return {

  availability: bridge.availability,

  isAllowed(value) {

   return enabled && approvedUrl(value) !== null;

  },

  async request(value) {

   const state = bridge.availability();

   if (state !== 'READY') {
    return emptyResult(state);
   }

   const url = approvedUrl(value);

   if (!url) {
    return emptyResult('REJECTED');
   }

   if (requests.has(url)) {
    return requests.get(url);
   }

   if (requests.size >= maxJobs) {
    return emptyResult('BUDGET_EXHAUSTED');
   }

   const pending = bridge.request(url);

   requests.set(url, pending);

   return pending;

  },

  async get(jobId, value) {

   return bridge.get(jobId, value);

  },

  diagnostics() {

   return {
    enabled,
    availability: bridge.availability(),
    allowedHosts: allowedHosts.length,
    timeoutMs,
    maxJobs,
    requested: requests.size,
    remaining: Math.max(
     0,
     maxJobs - requests.size
    )
   };

  }

 };

}
