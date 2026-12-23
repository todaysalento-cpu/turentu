import { lockCommercialVehicle } from './production-guard.repository.js';

export async function assertCommercialBooking(client, quotes) {
  const reject = () => { throw Object.assign(new Error('Offerta non disponibile: ripetere la ricerca'), { status: 409, code: 'COMMERCIAL_BOOKING_DENIED' }); };
  if (!Array.isArray(quotes) || quotes.length === 0) reject();
  const groups = quotes.map(q => {
    if (!q || typeof q !== 'object') reject();
    const pool = q.is_pool === true && String(q.id).startsWith('virtual_pop_');
    const raw = pool ? q.veicoli_pool_ids : [q.veicolo_id];
    if (!Array.isArray(raw)) reject();
    const ids = [...new Set(raw.map(Number))];
    if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) reject();
    return ids;
  });
  const ids = [...new Set(groups.flat())].sort((a,b) => a-b);
  const allowed = new Set();
  for (const id of ids) {
    const result = await lockCommercialVehicle(client,id);
    if (result.allowed) allowed.add(id);
  }
  const approved = groups.map(group => group.filter(id => allowed.has(id)));
  if (approved.some((group, index) => group.length !== groups[index].length)) reject();
  return approved;
}
