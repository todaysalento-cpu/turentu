export function evaluateCommercialEligibility(v) {
  if (!v) return { allowed: false, reason: 'VEHICLE_NOT_FOUND' };
  if (v.operator_type !== 'autista') return { allowed: false, reason: 'INVALID_OPERATOR' };
  if (v.operator_deleted_at !== null) return { allowed: false, reason: 'OPERATOR_DELETED_OR_UNKNOWN' };
  if (!['singolo', 'flotta'].includes(v.operator_mode)) return { allowed: false, reason: 'INVALID_OPERATOR_MODE' };
  if (v.operator_environment !== 'produzione') return { allowed: false, reason: 'OPERATOR_NOT_PRODUCTION' };
  if (v.vehicle_environment !== 'produzione') return { allowed: false, reason: 'VEHICLE_NOT_PRODUCTION' };
  if (v.commercial_enabled !== true) return { allowed: false, reason: 'COMMERCIAL_DISABLED' };
  if (v.vehicle_status !== 'attivo') return { allowed: false, reason: 'VEHICLE_NOT_ACTIVE' };
  if (v.verification_status !== 'verificato') return { allowed: false, reason: 'VEHICLE_NOT_VERIFIED' };
  if (!String(v.license_number ?? '').trim() || !String(v.license_city ?? '').trim()) return { allowed: false, reason: 'NCC_LICENSE_INCOMPLETE' };
  if (v.documents_approved !== true) return { allowed: false, reason: 'NCC_DOCUMENTS_NOT_APPROVED' };
  return { allowed: true, reason: 'AUTHORIZED' };
}
