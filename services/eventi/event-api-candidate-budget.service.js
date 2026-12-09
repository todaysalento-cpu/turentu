
export const API_CANDIDATE_BUDGET = Object.freeze({

 maxSourceProfiles: 30,

 maxSourceBytes: 64 * 1024,

 maxRunProfiles: 120,

 maxRunBytes: 256 * 1024

});

function serializedBytes(value) {

 return Buffer.byteLength(
  JSON.stringify(value),
  'utf8'
 );

}

function validLimit(value, maximum) {

 return Number.isSafeInteger(value) &&
  value > 0 &&
  value <= maximum;

}

export function createApiCandidateBudget({

 maxSourceProfiles =
  API_CANDIDATE_BUDGET.maxSourceProfiles,

 maxSourceBytes =
  API_CANDIDATE_BUDGET.maxSourceBytes,

 maxRunProfiles =
  API_CANDIDATE_BUDGET.maxRunProfiles,

 maxRunBytes =
  API_CANDIDATE_BUDGET.maxRunBytes

} = {}) {

 if (
  !validLimit(maxSourceProfiles, 30) ||
  !validLimit(maxSourceBytes, 65536) ||
  !validLimit(maxRunProfiles, 120) ||
  !validLimit(maxRunBytes, 262144) ||
  maxSourceBytes < 2 ||
  maxRunBytes < 2
 ) {

  throw new Error('INVALID_API_CANDIDATE_BUDGET');

 }

 const sources = new Map();

 let totalProfiles = 0;
 let totalBytes = 2;

 const counters = {

  reservations: 0,

  rejectedSourceProfiles: 0,

  rejectedSourceBytes: 0,

  rejectedRunProfiles: 0,

  rejectedRunBytes: 0,

  releasedSources: 0

 };

 function reserve(sourceKey, candidates) {

  if (
   typeof sourceKey !== 'string' ||
   !sourceKey.trim() ||
   sourceKey.length > 512 ||
   !Array.isArray(candidates)
  ) {

   return {
    accepted: false,
    status: 'INVALID_RESERVATION'
   };

  }

  if (candidates.length === 0) {

   release(sourceKey);

   return {
    accepted: true,
    status: 'RESERVED',
    profiles: 0,
    bytes: 2
   };

  }

  const profiles = candidates.length;

  if (profiles > maxSourceProfiles) {

   counters.rejectedSourceProfiles++;

   return {
    accepted: false,
    status: 'SOURCE_PROFILE_LIMIT'
   };

  }

  let bytes;

  try {

   bytes = serializedBytes(candidates);

  } catch {

   return {
    accepted: false,
    status: 'INVALID_METADATA'
   };

  }

  if (bytes > maxSourceBytes) {

   counters.rejectedSourceBytes++;

   return {
    accepted: false,
    status: 'SOURCE_BYTE_LIMIT'
   };

  }

  const previous = sources.get(sourceKey);

  const projectedProfiles =
   totalProfiles -
   (previous?.profiles ?? 0) +
   profiles;

  // Count each source array plus the
  // outer array separators and brackets.

  const remainingSources =
   sources.size - Number(Boolean(previous));

  const projectedBytes =
   totalBytes -
   (previous?.bytes ?? 0) -
   Number(Boolean(previous) && remainingSources > 0) +
   bytes +
   Number(remainingSources > 0);

  if (projectedProfiles > maxRunProfiles) {

   counters.rejectedRunProfiles++;

   return {
    accepted: false,
    status: 'RUN_PROFILE_LIMIT'
   };

  }

  if (projectedBytes > maxRunBytes) {

   counters.rejectedRunBytes++;

   return {
    accepted: false,
    status: 'RUN_BYTE_LIMIT'
   };

  }

  sources.set(sourceKey, {

   profiles,

   bytes

  });

  totalProfiles = projectedProfiles;
  totalBytes = projectedBytes;

  counters.reservations++;

  return {

   accepted: true,

   status: 'RESERVED',

   profiles,

   bytes

  };

 }

 function release(sourceKey) {

  const previous = sources.get(sourceKey);

  if (!previous) {

   return false;

  }

  sources.delete(sourceKey);

  totalProfiles -= previous.profiles;

  totalBytes -= previous.bytes;

  if (sources.size > 0) {

   totalBytes--;

  }

  counters.releasedSources++;

  return true;

 }

 function diagnostics() {

  return {

   sources: sources.size,

   totalProfiles,

   totalBytes,

   remainingProfiles:
    maxRunProfiles - totalProfiles,

   remainingBytes:
    maxRunBytes - totalBytes,

   limits: {

    maxSourceProfiles,

    maxSourceBytes,

    maxRunProfiles,

    maxRunBytes

   },

   ...counters

  };

 }

 return {

  reserve,

  release,

  diagnostics

 };

}
