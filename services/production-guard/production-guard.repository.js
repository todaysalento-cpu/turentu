import { evaluateCommercialEligibility } from './production-guard.service.js';

const REQUIRED = "'licenza_ncc','assicurazione','libretto'";
const FROM = ' FROM public.veicolo v LEFT JOIN public.utente u ON u.id = v.driver_id';
const SQL = `SELECT v.id AS vehicle_id, v.driver_id, u.tipo AS operator_type,
 u.eliminato_il AS operator_deleted_at, u.modalita_operativa AS operator_mode,
 u.ambiente_operativo AS operator_environment, v.ambiente_operativo AS vehicle_environment,
 v.abilitato_commercialmente AS commercial_enabled, v.stato AS vehicle_status,
 v.stato_verifica AS verification_status, v.numero_licenza_ncc AS license_number,
 v.comune_licenza AS license_city,
 (SELECT count(*) = 3 AND count(DISTINCT d.tipo) = 3 AND
         count(*) FILTER (WHERE d.stato = 'approvato' AND btrim(d.url) <> '') = 3
  FROM public.documenti_autista d
  WHERE d.veicolo_id = v.id AND d.autista_id = v.driver_id AND d.tipo IN (${REQUIRED})
 ) AS documents_approved` + FROM;

const validId = id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647;
export async function readCommercialVehicle(db, id) {
  const { rows } = await db.query(SQL + ' WHERE v.id = $1', [id]);
  return rows[0];
}
export async function checkVehicleCommercialEligibility(db, vehicleId) {
  const id = Number(vehicleId);
  if (!validId(id)) return { allowed: false, reason: 'INVALID_VEHICLE_ID' };
  try { return evaluateCommercialEligibility(await readCommercialVehicle(db, id)); }
  catch { return { allowed: false, reason: 'DATABASE_ERROR' }; }
}
export async function getCommercialVehicleIds(db) {
  const { rows } = await db.query(SQL);
  return new Set(rows.filter(v => evaluateCommercialEligibility(v).allowed).map(v => Number(v.vehicle_id)));
}

// Read documents in a separate statement after acquiring the vehicle/operator
// locks. A READ COMMITTED snapshot taken before waiting on a lock is stale.
export async function lockCommercialVehicleRows(client, id) {
  const { rows } = await client.query('SELECT v.id' + FROM.replace('LEFT JOIN', 'INNER JOIN') +
    ' WHERE v.id = $1 FOR UPDATE OF v, u', [id]);
  return rows.length === 1;
}
export async function lockCommercialVehicle(client, vehicleId) {
  const id = Number(vehicleId);
  if (!validId(id)) return { allowed: false, reason: 'INVALID_VEHICLE_ID' };
  if (!await lockCommercialVehicleRows(client, id)) return evaluateCommercialEligibility(null);
  return evaluateCommercialEligibility(await readCommercialVehicle(client, id));
}
