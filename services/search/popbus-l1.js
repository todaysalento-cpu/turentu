import { getDurataDistanza } from '../../utils/maps.util.js';
import { generaCoppieFermatePopbus } from './popbus-fermate-alternative.service.js';
import { classePercorrenza, QUALITA_PERCORRENZA } from '../popbus/v2/model.js';

// Directed stop IDs, never node IDs. Empty configuration keeps the previous catalog.
export const dynamicL1 = () => process.env.POPBUS_L1_DYNAMIC === '1' && !process.env.POPBUS_L1_PAIRS?.trim();
export const l1Enabled = () => dynamicL1() || Boolean(process.env.POPBUS_L1_PAIRS?.trim());

export async function cercaL1({pool, origine, destinazione, distanzaKm, partenza,
  eventoId = null, verso = 'andata', route, puntiDaConfermare = false}) {
  if (classePercorrenza({}, distanzaKm) !== 'BASSA' ||
      !['andata','ritorno'].includes(verso)) return [];
  const provisional = puntiDaConfermare === true && process.env.POPBUS_PUNTI_PROVVISORI === '1';
  const pairs = [...new Set((process.env.POPBUS_L1_PAIRS || '').split(',').map(p => p.trim()))];
  if (!dynamicL1() && !pairs.every(p => /^[1-9]\d{0,17}>[1-9]\d{0,17}$/.test(p))) return [];
  const {rows} = await pool.query(`
    WITH stops AS (
      SELECT f.id, n.id AS nodo, n.evento_id, f.posizione
      FROM public.pixel_fermate f JOIN public.nodi_territoriali n ON n.id=f.nodo_territoriale_id
      WHERE n.attivo AND f.attiva AND (f.verificata OR $8::boolean)
        AND f.nome !~* '^[[:space:]]*(\\[TEST PIXEL\\]|TEST PIXEL)'
        AND NOT ST_IsEmpty(f.posizione::geometry)
        AND (ST_X(f.posizione::geometry)<>0 OR ST_Y(f.posizione::geometry)<>0) AND f.google_place_id IS NULL
        AND NOT EXISTS (SELECT FROM public.pixel_fermate_test_metadata t WHERE t.fermata_id=f.id)
        AND NOT EXISTS (SELECT FROM public.pixel_fermate_fonti ff WHERE ff.fermata_id=f.id AND ff.stato_verifica='non_ammessa')
        AND ($1::text[] IS NOT NULL OR NOT EXISTS (SELECT FROM public.pixel_fermate_tratte t WHERE t.fermata_id=f.id))
        AND (to_jsonb(f)->'livelli_catalogo' = '["L1"]'::jsonb OR
             (n.evento_id IS NOT NULL AND COALESCE(to_jsonb(f)->>'livelli_catalogo','[]')='[]'))
    )
    SELECT a.id AS salita,b.id AS discesa,a.nodo AS origine,b.nodo AS destinazione
    FROM stops a CROSS JOIN stops b
    WHERE a.nodo<>b.nodo
      AND ($1::text[] IS NULL OR (a.id::text || '>' || b.id::text)=ANY($1::text[]))
      AND a.evento_id IS NOT DISTINCT FROM $2::bigint
      AND b.evento_id IS NOT DISTINCT FROM $3::bigint
      AND ST_DWithin(a.posizione::geography,ST_SetSRID(ST_Point($4,$5),4326)::geography,1500)
      AND ST_DWithin(b.posizione::geography,ST_SetSRID(ST_Point($6,$7),4326)::geography,1500)
    ORDER BY ST_Distance(a.posizione::geography,ST_SetSRID(ST_Point($4,$5),4326)::geography)
           + ST_Distance(b.posizione::geography,ST_SetSRID(ST_Point($6,$7),4326)::geography),
             a.id,b.id LIMIT 8`, [dynamicL1()?null:pairs, verso==='ritorno'?eventoId:null,
      verso==='andata'?eventoId:null, origine.lon, origine.lat, destinazione.lon, destinazione.lat, provisional]);
  const result = [];
  for (const r of rows) {
    const {coppie} = await generaCoppieFermatePopbus({pool, origine, destinazione,
      origineNodoId:r.origine, destinazioneNodoId:r.destinazione, startDatetime:partenza,
      fermateCatalogoIds:[r.salita,r.discesa], soloVerificate:!provisional, route: async (from,to) => {
        const metrics = await (route ?? getDurataDistanza)(from,to);
        return metrics?.distanzaKm > 0 && metrics.durataMs > 0 ? metrics : null;
      },
      maxDeviazionePct:QUALITA_PERCORRENZA.BASSA.maxDeviazionePct});
    result.push(...coppie.filter(c => c.origine_fermata_id===String(r.salita) &&
      c.destinazione_fermata_id===String(r.discesa) && c.distanza_tratta_km < 40));
  }
  for (const pair of result) {
    const unresolved = [pair.salita,pair.discesa].filter(p=>p.verificata !== true);
    for (const point of unresolved) point.da_confermare = true;
    pair.stato_territoriale = ['validato','parziale','provvisorio'][unresolved.length];
  }
  return result.sort((a,b)=>a.durata_totale_minuti-b.durata_totale_minuti);
}
