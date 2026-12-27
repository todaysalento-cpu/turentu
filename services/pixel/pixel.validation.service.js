import { rileggiDomanda, rileggiLivello, livelliAttivi } from '../search/popbus-livelli.js';
import { rileggiL2Dinamico } from '../search/popbus-l2-dynamic.service.js';
import { rileggiL3Domanda } from '../search/popbus-l3-demand.service.js';
import { rileggiL1Domanda } from '../search/popbus-l1-demand.service.js';
import { rileggiEventoDomanda } from '../search/popbus-event-demand.service.js';
// Turentu POPBUS + PIXEL — validazione server-side condivisa (Stripe / wallet).
// Usare ESCLUSIVAMENTE il client pg della transazione corrente (BEGIN ... COMMIT/ROLLBACK).
// I nodi territoriali e l'eventuale punto di raccolta provengono dal preventivo server.

const pixelError = (message, status = 422) => {
  const error = new Error(message);
  error.status = status;
  return error;
};

// Le chiavi PostgreSQL sono bigint: validiamo ID rappresentabili senza perdita
// di precisione in JavaScript, e li passiamo al driver come stringhe.
const integerId = (value) => {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return null;
  const str = String(value).trim();
  if (!/^[1-9]\d*$/.test(str)) return null;
  try {
    const id = BigInt(str);
    return id <= BigInt(Number.MAX_SAFE_INTEGER) ? str : null;
  } catch {
    return null;
  }
};

export function isPopbusSlot(slot) {
  const kind = String(slot?.tipo ?? slot?.tipo_corsa ?? '')
    .toLowerCase()
    .replace(/[-_\s]/g, '');
  const id = String(slot?.id ?? '');
  return kind === 'popbus' || id.startsWith('virtual_pop_') ||
    id.startsWith('dir_') || id === 'nuova_proposta';
}

/**
 * Valida i nodi territoriali del preventivo fresco PIXEL, nella transazione corrente.
 * Verifica anche la fermata proposta per il nodo di raccolta, se presente.
 * Non accetta nodi territoriali autorevoli dal payload del client.
 */
export async function validatePixelStops(client, slot, quotation = null) {
  if (!isPopbusSlot(slot)) return null;
  if (!client || typeof client.query !== 'function') {
    throw pixelError('PIXEL: connessione transazionale non disponibile', 503);
  }
  if (!quotation || !isPopbusSlot(quotation)) {
    throw pixelError('PIXEL: quotazione POPBUS autorevole mancante', 409);
  }
  const originNode = integerId(quotation.origine_nodo_territoriale_id);
  const destNode = integerId(quotation.destinazione_nodo_territoriale_id);
  if (!originNode || !destNode || originNode === destNode) {
    throw pixelError('PIXEL: nodi territoriali del preventivo mancanti o non validi', 409);
  }
  const result = await client.query(
    `SELECT id, attivo FROM public.nodi_territoriali
      WHERE id = ANY($1::bigint[]) ORDER BY id FOR SHARE`,
    [[originNode, destNode]]
  );
  const origin = result.rows.find(row => String(row.id) === originNode);
  const destination = result.rows.find(row => String(row.id) === destNode);
  // L2 dinamica conserva la domanda anche su nodi ISTAT non operativi.
  // Il reader dedicato verifica nuovamente territorio e identita dei punti;
  // non rimette mai la richiesta in stato validato.
  const domandaL2=quotation.livello_popbus==='L2' &&
    quotation.fermate_pixel_popbus?.salita?.l2_dinamica===true &&
    quotation.fermate_pixel_popbus?.discesa?.l2_dinamica===true;
  const domandaL1=quotation.livello_popbus==='L1' && quotation.evento_id==null &&
    quotation.fermate_pixel_popbus?.salita?.l1_dinamica===true && quotation.fermate_pixel_popbus?.discesa?.l1_dinamica===true;
  const domandaL3=quotation.livello_popbus==='L3' && quotation.evento_id==null && quotation.fermate_pixel_popbus?.salita?.l3_dinamica===true && quotation.fermate_pixel_popbus?.discesa?.l3_dinamica===true;
  const domandaEvento=quotation.evento_id!=null && quotation.fermate_pixel_popbus?.salita?.evento_dinamico===true && quotation.fermate_pixel_popbus?.discesa?.evento_dinamico===true;
  if (!origin || !destination || (!domandaEvento && !domandaL1 && !domandaL2 && !domandaL3 && (origin.attivo !== true || destination.attivo !== true))) {
    throw pixelError('PIXEL: nodi territoriali non esistenti o inattivi', 409);
  }
  if (quotation.livello_popbus) {
    const livello=quotation.livello_popbus;
    const pair=quotation.fermate_pixel_popbus;
    const readPair=pair?.salita?.riferimento_nodo===true ? rileggiDomanda : rileggiLivello;
    const fresh=domandaEvento ? await rileggiEventoDomanda(client,quotation) : domandaL1 ? await rileggiL1Domanda(client,quotation) : domandaL3 ? await rileggiL3Domanda(client,quotation) : domandaL2 ? await rileggiL2Dinamico(client,quotation) :
      await readPair(client,livello,originNode,destNode,quotation.evento_id??null,quotation.evento_tratta);
    if (!livelliAttivi() || !fresh || !['salita','discesa'].every(k=>
        ['nome','lat','lon','fermata_id','verificata','nodo_territoriale_id','riferimento_nodo'].every(f=>fresh[k][f]===pair?.[k]?.[f]))) {
      throw pixelError('Punti cambiati, ripeti la ricerca',409);
    }
    return { stato_territoriale:'provvisorio', livello_popbus:livello,
      origine_nodo_territoriale_id:originNode,destinazione_nodo_territoriale_id:destNode,
      origine_fermata_id:null,destinazione_fermata_id:null,fermate_catalogo:fresh };
  }
  async function verificaFermata(fermata, nodo) {
    if (!fermata) return null;
    const id = integerId(fermata.fermata_id);
    if (!id || integerId(fermata.nodo_territoriale_id ?? fermata.nodo_id) !== nodo) {
      throw pixelError('POPBUS: fermata cambiata, ripetere la ricerca', 409);
    }

    const { rows } = await client.query(`
      SELECT f.id, f.nodo_territoriale_id, f.nome, ST_Y(f.posizione::geometry) AS lat, ST_X(f.posizione::geometry) AS lon,
             f.verificata, f.google_place_id, f.google_geo_scade_il
      FROM public.pixel_fermate f
      WHERE f.id = $1 AND f.nodo_territoriale_id = $2 AND f.attiva
        AND ($3::boolean IS FALSE OR ((f.verificata IS TRUE) = $5::boolean AND f.google_place_id IS NULL AND
          (to_jsonb(f)->'livelli_catalogo'='["L1"]'::jsonb OR
            ($4::boolean AND COALESCE(to_jsonb(f)->>'livelli_catalogo','[]')='[]'))))
        AND upper(ltrim(f.nome)) NOT LIKE 'TEST PIXEL%'
        AND upper(ltrim(f.nome)) NOT LIKE '[TEST PIXEL]%'
        AND NOT EXISTS (
          SELECT 1 FROM public.pixel_fermate_test_metadata t WHERE t.fermata_id = f.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.pixel_fermate_fonti ff
          WHERE ff.fermata_id = f.id AND ff.stato_verifica = 'non_ammessa'
        )
      FOR SHARE OF f
    `, [id, nodo, quotation.l1_selezione === true, Boolean(quotation.evento_id) &&
      nodo === (quotation.evento_tratta === 'ritorno' ? originNode : destNode), fermata.da_confermare !== true]);
    const corrente = rows[0];
    if (!corrente || corrente.lat !== fermata.lat || corrente.lon !== fermata.lon) {
      throw pixelError('POPBUS: fermata cambiata, ripetere la ricerca', 409);
    }
    if (corrente.google_place_id != null) {
      const partenza = new Date(quotation.start_datetime).getTime();
      const scadenza = new Date(corrente.google_geo_scade_il).getTime();
      if (!Number.isFinite(partenza) || !Number.isFinite(scadenza) ||
          scadenza <= Math.max(Date.now(), partenza + 12 * 3600000)) {
        throw pixelError('POPBUS: fermata provvisoria scaduta, ripetere la ricerca', 409);
      }
    }
    return corrente;
  }

  const raccolta = quotation.raccolta_popbus;
  const assegnazione = quotation.fermate_pixel_popbus;
  const salita = await verificaFermata(raccolta ?? assegnazione?.salita, originNode);
  const discesa = await verificaFermata(assegnazione?.discesa, destNode);
  if (quotation.fermate_catalogo_prenotabili === true && (!salita || !discesa)) {
    throw pixelError('POPBUS: servono entrambe le fermate del catalogo', 409);
  }
  if (salita && discesa && String(salita.id) === String(discesa.id)) {
    throw pixelError('POPBUS: salita e discesa devono essere distinte, ripetere la ricerca', 409);
  }
  return {
    ...(quotation.l1_selezione && {stato_territoriale:
      ['validato','parziale','provvisorio'][[salita,discesa].filter(f=>!f?.verificata).length]}),
    origine_nodo_territoriale_id: originNode,
    destinazione_nodo_territoriale_id: destNode,
    origine_fermata_id: salita?.id ?? null,
    destinazione_fermata_id: discesa?.id ?? null,
    ...(quotation.fermate_catalogo_prenotabili === true && { fermate_catalogo: { salita, discesa } }),
    ...(raccolta && { raccolta_popbus: salita, raccolta_google: salita.google_place_id != null })
  };
}