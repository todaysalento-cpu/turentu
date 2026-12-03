
import {
  normalizzaNomeStrada
} from './territorial-osm-street-search.service.js';

import {
  classificaAliasStradaOsmNcc
} from './ncc-classificazione-alias-osm.service.js';

// NCC_RICERCA_ALIAS_INDICIZZATI_V293G9G

const LIMITE = 10000;

const FONTI = [
  'alt_name',
  'official_name',
  'short_name',
  'old_name'
];

export async function verificaAliasIndicizzatiNcc(
  db,
  stradaA,
  stradaB,
  codiceIstatComune
) {
  const codice = String(codiceIstatComune ?? '');

  const esito = (stato, extra = {}) => ({
    stato,
    valido: false,
    richiesto: null,
    restituito: null,
    autorizzaValidazioneAutomatica: false,
    puntoPrelievo: null,
    ...extra
  });

  if (
    typeof stradaA !== 'string' ||
    typeof stradaB !== 'string' ||
    !/^\d{6}$/.test(codice)
  ) {
    return esito('INPUT_NON_VALIDO');
  }

  const a = normalizzaNomeStrada(stradaA);
  const b = normalizzaNomeStrada(stradaB);

  if (!a || !b || a === b) {
    return esito('INPUT_NON_VALIDO');
  }

  let risultato;

  try {
    risultato = await db.query(
      `WITH importazioni AS (
         SELECT id
         FROM public.territorial_osm_strade_importazioni
         WHERE attiva = true
           AND stato = 'COMPLETATO'
       ),
       controllo AS (
         SELECT
           COUNT(*)::int AS importazioni_attive,
           MIN(id)::text AS importazione_id
         FROM importazioni
       ),
       comune AS (
         SELECT EXISTS (
           SELECT 1
           FROM public.territorial_osm_strade_attive
           WHERE codice_istat_comune = $1
             AND nome IS NOT NULL
         ) AS presente
       ),
       principali AS (
         SELECT importazione_id, id
         FROM public.territorial_osm_strade_attive
         WHERE codice_istat_comune = $1
           AND nome_normalizzato = ANY($2::text[])
       ),
       alternativi AS (
         SELECT s.importazione_id, s.id
         FROM public.territorial_osm_strade_alias a
         JOIN public.territorial_osm_strade_attive s
           ON s.importazione_id = a.importazione_id
          AND s.id = a.strada_id
         WHERE s.codice_istat_comune = $1
           AND a.alias_normalizzato = ANY($2::text[])
           AND a.fonte = ANY($3::text[])
           AND s.nome IS NOT NULL
       ),
       pertinenti AS (
         SELECT * FROM principali
         UNION
         SELECT * FROM alternativi
       ),
       evidenze AS (
         SELECT DISTINCT
           s.nome,
           s.codice_istat_comune,
           s.tags->>'alt_name' AS alt_name,
           s.tags->>'official_name' AS official_name,
           s.tags->>'short_name' AS short_name,
           s.tags->>'old_name' AS old_name
         FROM pertinenti p
         JOIN public.territorial_osm_strade_attive s
           ON s.importazione_id = p.importazione_id
          AND s.id = p.id
         WHERE s.nome IS NOT NULL
         LIMIT $4
       )
       SELECT
         controllo.*,
         comune.presente AS comune_presente,
         COALESCE(
           (SELECT jsonb_agg(to_jsonb(evidenze))
            FROM evidenze),
           '[]'::jsonb
         ) AS evidenze
       FROM controllo
       CROSS JOIN comune`,
      [codice, [a, b], FONTI, LIMITE + 1]
    );
  } catch (errore) {
    if (
      ['42P01', '42703'].includes(errore?.code)
    ) {
      return esito(
        'CATALOGO_ALIAS_NON_DISPONIBILE'
      );
    }

    throw errore;
  }

  const r = risultato.rows?.[0];

  if (
    !r ||
    r.importazioni_attive !== 1 ||
    !r.importazione_id
  ) {
    return esito(
      'IMPORTAZIONE_OSM_NON_UNIVOCA'
    );
  }

  if (r.comune_presente !== true) {
    return esito(
      'CATALOGO_COMUNALE_NON_DISPONIBILE'
    );
  }

  const rows = r.evidenze;

  if (!Array.isArray(rows)) {
    return esito(
      'CATALOGO_ALIAS_NON_VERIFICABILE'
    );
  }

  if (rows.length > LIMITE) {
    return esito(
      'CATALOGO_ALIAS_LIMITE_SUPERATO'
    );
  }

  if (rows.some(
    r => String(r?.codice_istat_comune) !== codice
  )) {
    return esito(
      'CATALOGO_TERRITORIALE_NON_COERENTE'
    );
  }

  const richiesto = classificaAliasStradaOsmNcc(
    stradaA, codice, rows
  );

  const restituito = classificaAliasStradaOsmNcc(
    stradaB, codice, rows
  );

  return esito('RICERCA_INDICIZZATA_COMPLETATA', {
    codiceIstatComune: codice,
    importazioneId: String(r.importazione_id),
    richiesto,
    restituito,
    righeAnalizzate: rows.length,
    fonte: 'OPENSTREETMAP',
    strategia: 'INDICE_ALIAS'
  });
}
