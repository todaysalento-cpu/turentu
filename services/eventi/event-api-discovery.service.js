
import {
 detectEventArray
} from './event-api-schema.service.js';

import {
 mapConfiguredApiEvent
} from './event-api-mapping.service.js';

import {
 inferImageMapping,
 extractMappedImages
} from './event-api-image-mapping.service.js';

import {
 validateApiUrl
} from './event-api-url-validation.service.js';

import {
 validateDiscoveryMetadata
} from './event-api-metadata-validation.service.js';

// Pure discovery:
// no network requests, script execution,
// credential replay or raw response persistence.

export function discoverEventApis(
 observations,
 { allowedHosts = [] } = {}
) {
 if (!Array.isArray(allowedHosts)) {
  return [];
 }

 const results = new Map();

 const entries = Array.isArray(observations)
  ? observations.slice(0, 100)
  : [];

 for (const entry of entries) {
  if (
   !entry ||
   entry.method !== 'GET' ||
   entry.status !== 200 ||
   !/^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i.test(
    entry.contentType || ''
   )
  ) continue;

  // Shared endpoint and parameter validation.

  let validated;

  try {
   validated = validateApiUrl(
    entry.url,
    {
     allowedHosts,
     allowCursor: false
    }
   );
  } catch {
   continue;
  }

  let payload = entry.body;

  if (
   typeof payload !== 'string' ||
   Buffer.byteLength(payload) > 2097152
  ) continue;

  try {
   payload = JSON.parse(payload);
  } catch {
   continue;
  }

  const found = detectEventArray(payload);

  if (!found) continue;

  const sample = found.records.slice(0, 30);

  if (!sample.length) continue;

  const fieldMapping = found.fieldMapping;

  const imageMapping = inferImageMapping(
   sample
  );

  const events = [];

  for (const raw of sample) {
   const event = mapConfiguredApiEvent(
    raw,
    fieldMapping
   );

   if (!event) continue;

   event.imageCandidates = [...new Set([
    ...event.imageCandidates,
    ...extractMappedImages(
     raw,
     imageMapping
    )
   ])].slice(0, 30);

   events.push(event);
  }

  if (
   !events.length ||
   events.length / sample.length < 0.6
  ) continue;

  // Validate and reconstruct metadata.
  // Never transfer arbitrary response properties.

  let metadata;

  try {
   metadata = validateDiscoveryMetadata({
    path: found.path,
    fieldMapping,
    imageMapping,
    mappingConfidence:
     found.confidence ?? {},
    paginationConfig: {
     mode: 'unverified'
    }
   });
  } catch {
   continue;
  }

  const candidate = {
   url: validated.safeUrl,

   parameters: validated.parameters,

   sampleCount: events.length,

   score: events.length / sample.length,

   imageCoverage: events.filter(
    e => e.imageCandidates.length
   ).length / events.length,

   ...metadata,

   requiresApproval: true
  };

  const previous = results.get(
   candidate.url
  );

  if (
   !previous ||
   candidate.score > previous.score ||
   (
    candidate.score === previous.score &&
    candidate.sampleCount > previous.sampleCount
   )
  ) {
   results.set(
    candidate.url,
    candidate
   );
  }
 }

 return [...results.values()].sort(
  (a, b) =>
   b.score - a.score ||
   b.sampleCount - a.sampleCount
 );
}
