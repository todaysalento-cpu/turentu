import {
 getEventAuthorizationPool
} from './event-authorization-db.service.js';
import {
 createApiCandidateAuthorization
} from './event-api-candidate-authorization.service.js';

import {
 detectDynamicEventPage
} from './event-dynamic-detection.service.js';

import {
 validateDynamicJobUrl
} from './event-dynamic-job-url.service.js';

import {
 createDynamicSourceAuthorization
} from './event-dynamic-source-authorization.service.js';

import {
 createBackendDynamicDiscovery
} from './event-dynamic-discovery-backend.service.js';
const dedicatedAuthorizationDb = {

 query(text, values) {

  return getEventAuthorizationPool().query(
   text,
   values
  );

 },

 connect() {

  return getEventAuthorizationPool().connect();

 }

};
export function createDynamicAutoEnqueue({
 db,
 redis,
 env = process.env,
 backend,
 authorization
} = {}) {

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

 const bridge = backend ??
  createBackendDynamicDiscovery({
   redis,
   env
  });

 const authorizationDb =
  db ?? dedicatedAuthorizationDb;

 const auth = authorization ??
  createDynamicSourceAuthorization({
   db: authorizationDb,
   allowedHosts,
   timeoutMs: 2000,
   permission: 'discovery_abilitata'
  });
 function result(status, extra = {}) {

  return {
   status,
   dynamic: false,
   score: 0,
   reasons: [],
   jobId: null,
   sourceId: null,
   html: null,
   apiCandidates: [],
   ...extra
  };

 }

 return {

  async inspect({
   url,
   html,
   eventCount = 0
  } = {}) {

   let detection;

   try {

    detection = detectDynamicEventPage(
     html,
     {
      url,
      eventCount
     }
    );

   } catch {

    return result('DETECTION_FAILED');

   }

   const metadata = {
    dynamic: detection.dynamic,
    score: detection.score,
    reasons: detection.reasons
   };

   if (!detection.dynamic) {

    return result(
     'NOT_DYNAMIC',
     metadata
    );

   }

   if (env.EVENT_DYNAMIC_RENDER_ENABLED !== 'true') {

    return result(
     'DISABLED',
     metadata
    );

   }

   try {

    const availability = bridge.availability();

    if (availability !== 'READY') {

     return result(
      availability,
      metadata
     );

    }

    const validation = validateDynamicJobUrl(
     url,
     { allowedHosts }
    );

    if (!validation.valid) {

     return result(
      validation.status,
      metadata
     );

    }

    // Conservative initial policy:
    // URLs containing query parameters
    // require a future explicit parameter policy.

    const parsed = new URL(
     validation.navigationUrl
    );

    if (parsed.search) {

     return result(
      'QUERY_POLICY_REQUIRED',
      metadata
     );

    }

    if (!bridge.isAllowed(validation.navigationUrl)) {

     return result(
      'URL_NOT_ALLOWED',
      metadata
     );

    }

    const permission = await auth.authorize(
     validation.navigationUrl
    );

    if (!permission.authorized) {

     return result(
      permission.status,
      metadata
     );

    }

    if (
     permission.navigationUrl !==
     validation.navigationUrl
    ) {

     return result(
      'AUTHORIZATION_URL_MISMATCH',
      metadata
     );

    }

    const job = await bridge.request(
     validation.navigationUrl
    );
// V3.4.4G.6G.3F:
// Revalidate authorization before exposing
// any completed rendering result.

let finalPermission = null;

if (job.status === 'COMPLETED') {

 try {

  finalPermission = await auth.authorize(
   validation.navigationUrl
  );

 } catch {

  return result(
   'AUTHORIZATION_FAILED',
   metadata
  );

 }

 if (finalPermission?.authorized !== true) {

  return result(
   finalPermission?.status ??
    'AUTHORIZATION_FAILED',
   metadata
  );

 }

 if (
  finalPermission.sourceId !==
  permission.sourceId
 ) {

  return result(
   'SOURCE_ID_MISMATCH',
   metadata
  );

 }

 if (
  finalPermission.hostname !==
  parsed.hostname
 ) {

  return result(
   'SOURCE_DOMAIN_MISMATCH',
   metadata
  );

 }

 if (
  finalPermission.navigationUrl !==
  validation.navigationUrl
 ) {

  return result(
   'AUTHORIZATION_URL_MISMATCH',
   metadata
  );

 }

}
    // V3.4.4G.6E:
    // Recover, validate, deduplicate and authorize
    // API candidates returned by the rendering worker.

    let apiCandidates = [];
    let apiRecovery = null;

    if (
     job.status === 'COMPLETED' &&
     Array.isArray(job.apiCandidates) &&
     job.apiCandidates.length > 0
    ) {

     try {

     const verifiedApiAuthorization =
 createApiCandidateAuthorization({

  allowedHosts,

  authorization: {

   async authorize(value) {

    if (
     value !== validation.navigationUrl ||
     finalPermission?.authorized !== true
    ) {

     return {
      authorized: false,
      status: 'AUTHORIZATION_FAILED'
     };

    }

    return finalPermission;

   }

  }

 });

const recovered =
 await verifiedApiAuthorization.recover({

        navigationUrl: validation.navigationUrl,

        sourceId: permission.sourceId,

        candidates: job.apiCandidates

       });

      apiRecovery = {

       status: recovered.status,

       diagnostics: recovered.diagnostics ?? null

      };

      if (recovered.status === 'COMPLETED') {

       apiCandidates = recovered.candidates;

      }

     } catch {

      apiRecovery = {

       status: 'API_RECOVERY_FAILED',

       diagnostics: null

      };

     }

    }

    return result(job.status, {

     ...metadata,

     sourceId: permission.sourceId,

     jobId: job.jobId ?? null,

     html: job.status === 'COMPLETED'
      ? job.html ?? null
      : null,

     apiCandidates,

     ...(apiRecovery ? { apiRecovery } : {})

    });

   } catch {

    return result(
     'AUTO_ENQUEUE_FAILED',
     metadata
    );

   }

  },

  diagnostics() {

   return bridge.diagnostics();

  }

 };

}
