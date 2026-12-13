
import {
 createDynamicSourceAuthorization
} from './event-dynamic-source-authorization.service.js';

import {
 resolveEventSourceNavigation
} from './event-source-navigation.service.js';

import {
 deduplicateApiCandidates
} from './event-api-candidate-recovery.service.js';

export function createApiCandidateAuthorization({
 db,
 allowedHosts = [],
 authorization = null,
 permission = 'discovery_abilitata'
} = {}) {

 const hosts = [...new Set(
  Array.from(allowedHosts)
   .filter(host => typeof host === 'string')
   .map(host => host.trim().toLowerCase())
   .filter(Boolean)
 )];

 const sourceAuthorization =
  authorization ??
  createDynamicSourceAuthorization({
   db,
   allowedHosts: hosts,
   permission
  });

 function result(status, extra = {}) {

  return {
   status,
   sourceId: null,
   hostname: null,
   candidates: [],
   diagnostics: null,
   ...extra
  };

 }

 return {

  async recover({
   navigationUrl,
   sourceId,
   candidates
  } = {}) {

   const navigation =
    resolveEventSourceNavigation(
     navigationUrl,
     { allowedHosts: new Set(hosts) }
    );

   if (!navigation) {

    return result('URL_NOT_ALLOWED');

   }

   if (
    typeof sourceId !== 'string' ||
    !/^[1-9][0-9]*$/.test(sourceId)
   ) {

    return result('SOURCE_ID_INVALID');

   }

   let authorized;

   try {

    authorized =
     await sourceAuthorization.authorize(
      navigation.navigationUrl
     );

   } catch {

    return result('AUTHORIZATION_FAILED');

   }

   if (authorized?.authorized !== true) {

const knownStatuses = new Set([
    'URL_NOT_ALLOWED',
    'DATABASE_UNAVAILABLE',
    'DATABASE_TIMEOUT',
    'SOURCE_NOT_REGISTERED',
    'SOURCE_DOMAIN_MISMATCH',
    'SOURCE_DISABLED',
    'SOURCE_ID_INVALID'
]);

    return result(
     knownStatuses.has(authorized?.status)
      ? authorized.status
      : 'AUTHORIZATION_FAILED'
    );

   }

   if (authorized.sourceId !== sourceId) {

    return result('SOURCE_ID_MISMATCH');

   }

   if (
    authorized.hostname !== navigation.hostname
   ) {

    return result('SOURCE_DOMAIN_MISMATCH');

   }

   if (
    authorized.navigationUrl !==
     navigation.navigationUrl
   ) {

    return result('SOURCE_URL_MISMATCH');

   }

   const recovered = deduplicateApiCandidates(
    candidates,
    {
     allowedHosts: [navigation.hostname]
    }
   );

   if (recovered.status !== 'COMPLETED') {

    return result(recovered.status, {
     diagnostics: recovered.diagnostics
    });

   }

   const associated = recovered.candidates.map(
    candidate => ({
     ...candidate,
     sourceId: authorized.sourceId,
     sourceHostname: navigation.hostname,
     requiresApproval: true
    })
   );

   return result('COMPLETED', {

    sourceId: authorized.sourceId,

    hostname: navigation.hostname,

    candidates: associated,

    diagnostics: {
     ...recovered.diagnostics,
     associated: associated.length,
     associatedBytes: Buffer.byteLength(
      JSON.stringify(associated),
      'utf8'
     )
    }

   });

  }

 };

}
