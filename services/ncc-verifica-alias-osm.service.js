
import {
  classificaAliasStradaOsmNcc
} from './ncc-classificazione-alias-osm.service.js';

// NCC_VERIFICA_ALIAS_OSM_V293G5A

const LIMITE = 10000;

export async function verificaAliasStradaOsmNcc(
  db,
  strada,
  codiceIstatComune
) {
  const codice = String(
    codiceIstatComune ?? ''
  );

  const esito = (stato, extra = {}) => ({
    stato,
    valido: false,
    nome: null,
    candidati: [],
    evidenze: [],
    autorizzaValidazioneAutomatica: false,
    puntoPrelievo: null,
    ...extra
  });

  if (
    typeof strada !== 'string' ||
    !strada.trim() ||
    !/^\d{6}$/.test(codice)
  ) {
    return esito('INPUT_NON_VALIDO');
  }

  let rows;

  try {
    ({ rows } = await db.query(
      `SELECT DISTINCT
         nome,
         codice_istat_comune,
         tags->>'alt_name' AS alt_name,
         tags->>'official_name' AS official_name,
         tags->>'short_name' AS short_name,
         tags->>'old_name' AS old_name
       FROM public.territorial_osm_strade_attive
       WHERE codice_istat_comune = $1
         AND nome IS NOT NULL
       LIMIT $2`,
      [codice, LIMITE + 1]
    ));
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

  if (!rows.length) {
    return esito(
      'CATALOGO_COMUNALE_NON_DISPONIBILE'
    );
  }

  if (rows.length > LIMITE) {
    return esito(
      'CATALOGO_ALIAS_LIMITE_SUPERATO'
    );
  }

  const risultato =
    classificaAliasStradaOsmNcc(
      strada,
      codice,
      rows
    );

  return {
    ...risultato,
    righeCatalogoAnalizzate: rows.length,
    fonte: 'OPENSTREETMAP',
    autorizzaValidazioneAutomatica: false,
    puntoPrelievo: null
  };
}
