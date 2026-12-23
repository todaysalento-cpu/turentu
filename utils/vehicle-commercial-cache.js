import { removeVeicolo, loadCachesUltra } from '../services/search/search.cache.js';

// Post-commit only: failure must never be reported as a rolled-back DB mutation.
export async function refreshVehicleCommercialCache(id) {
  try {
    await removeVeicolo(id);
    await loadCachesUltra(true);
    return 'aggiornata';
  } catch (error) {
    console.error('[RC6 CACHE]',id,error.code||error.name);
    return 'da_aggiornare';
  }
}
