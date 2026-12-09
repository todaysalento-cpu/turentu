import { saveApiProfile } from './event-api-profile-store.service.js';

// Register only authorized discovery candidates. Never approve profiles.
export async function registerDiscoveredApiProfiles(db, domain, candidates, {
  save = saveApiProfile
} = {}) {
  const result = { received: 0, registered: 0, skipped: 0, failed: 0, profiles: [] };
  if (!Array.isArray(candidates)) return result;
  result.received = candidates.length;
  if (typeof domain !== 'string' || !domain || candidates.length > 30) {
    result.skipped = candidates.length;
    return result;
  }
  if (!candidates.length) return result;
  let source;
  try {
    const { rows } = await db.query(
      `SELECT id::text AS id, dominio FROM public.event_image_sources
       WHERE dominio = $1 AND ricerca_abilitata IS TRUE`, [domain]
    );
    source = rows[0];
  } catch {
    result.failed = candidates.length;
    return result;
  }
  if (!source) {
    result.skipped = candidates.length;
    return result;
  }
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || candidate.requiresApproval !== true ||
        candidate.requiresReview || candidate.sourceId !== source.id ||
        candidate.sourceHostname !== source.dominio ||
        typeof candidate.profileUrl !== 'string' || seen.has(candidate.profileUrl)) {
      result.skipped++;
      continue;
    }
    seen.add(candidate.profileUrl);
    try {
      const row = await save(db, source.id, candidate);
      result.registered++;
      result.profiles.push({ id: String(row.id), status: row.status });
    } catch {
      result.failed++;
    }
  }
  return result;
}
