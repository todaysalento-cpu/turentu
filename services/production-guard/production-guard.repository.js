import { evaluateCommercialEligibility } from './production-guard.service.js';
const SQL = `SELECT v.id AS vehicle_id, v.driver_id, u.tipo AS operator_type, u.eliminato_il AS operator_deleted_at, u.modalita_operativa AS operator_mode, u.ambiente_operativo AS operator_environment, v.ambiente_operativo AS vehicle_environment, v.abilitato_commercialmente AS commercial_enabled, v.stato AS vehicle_status, v.stato_verifica AS verification_status, v.numero_licenza_ncc AS license_number, v.comune_licenza AS license_city FROM public.veicolo v LEFT JOIN public.utente u ON u.id = v.driver_id`;
export async function checkVehicleCommercialEligibility(db, vehicleId) {
  const id = Number(vehicleId);
  if (!Number.isSafeInteger(id) || id <= 0) return { allowed: false, reason: 'INVALID_VEHICLE_ID' };
  try {
    const { rows } = await db.query(SQL + ' WHERE v.id = $1', [id]);
    return evaluateCommercialEligibility(rows[0]);
  } catch {
    return { allowed: false, reason: 'DATABASE_ERROR' };
  }
}
export async function getCommercialVehicleIds(db) {
  const { rows } = await db.query(SQL);
  return new Set(rows.filter(v => evaluateCommercialEligibility(v).allowed).map(v => Number(v.vehicle_id)));
}

export async function lockCommercialVehicle(client, vehicleId) {
  const id = Number(vehicleId);
  if (!Number.isSafeInteger(id) || id <= 0) return { allowed: false, reason: 'INVALID_VEHICLE_ID' };
  const query = SQL.replace('LEFT JOIN', 'INNER JOIN') + ' WHERE v.id = $1 FOR UPDATE OF v, u';
  const { rows } = await client.query(query, [id]);
  return evaluateCommercialEligibility(rows[0]);
}
