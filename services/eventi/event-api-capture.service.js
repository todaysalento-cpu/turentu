
import {
 discoverEventApis
} from './event-api-discovery.service.js';

import {
 validateApiUrl
} from './event-api-url-validation.service.js';

// In-memory only.
// Never retain raw response bodies or replay requests.

export function createApiCapture(allowedHosts) {
 if (!Array.isArray(allowedHosts)) {
  throw new TypeError('CAPTURE_HOSTS_REQUIRED');
 }

 const hosts = [...allowedHosts];

 const candidates = new Map();

 let count = 0;
 let bytes = 0;

 return {
  observe(request, response) {
   try {
    if (
     !['fetch', 'xhr'].includes(
      request.resourceType()
     ) ||
     request.method() !== 'GET' ||
     response.status !== 200 ||
     response.url !== request.url()
    ) return;

    if (
     !/^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i.test(
      response.contentType || ''
     )
    ) return;

    if (
     !Buffer.isBuffer(response.body) ||
     response.body.length > 2097152 ||
     count >= 30 ||
     bytes + response.body.length > 8388608
    ) return;

    // Centralized URL and parameter validation.
    // Opaque cursors are not accepted during capture.

    const validated = validateApiUrl(
     response.url,
     {
      allowedHosts: hosts,
      allowCursor: false
     }
    );

    count++;
    bytes += response.body.length;

    const discovered = discoverEventApis(
     [{
      url: validated.safeUrl,
      method: 'GET',
      status: 200,
      contentType: response.contentType,
      body: response.body.toString('utf8')
     }],
     {
      allowedHosts: hosts
     }
    );

    for (const candidate of discovered) {
     candidates.set(
      candidate.url,
      candidate
     );
    }

   } catch {
    // Discovery must not interrupt rendering.
   }
  },

  results() {
   return [...candidates.values()].sort(
    (a, b) =>
     b.score - a.score ||
     b.sampleCount - a.sampleCount
   );
  }
 };
}
