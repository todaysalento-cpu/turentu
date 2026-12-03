
import {
  analizzaStradaNumerataNcc
} from './ncc-parser-strade-numerate.service.js';

// NCC_VERIFICA_STRADE_NUMERATE_OSM_V293F4C

export async function verificaStradaNumerataOsmNcc(
  db,
  riferimento,
  codiceIstatComune
) {
  const analisi =
    analizzaStradaNumerataNcc(riferimento);

  const codice = String(
    codiceIstatComune ?? ''
  ).trim();

  const esito = (stato, extra = {}) => ({
    stato,
    ref: analisi.ref,
    codiceIstatComune: codice,
    analisi,
    candidati: [],
    segmenti: 0,
    valido: false,
    richiedeApprofondimento: true,
    autorizzaValidazioneAutomatica: false,
    puntoPrelievo: null,
    ...extra
  });

  if (
    !analisi.riconosciuta ||
    !analisi.ref ||
    !/^\d{6}$/.test(codice)
  ) {
    return esito('DATI_INSUFFICIENTI');
  }

  if (
    ![
      'STRADA_NUMERATA_CON_CIVICO',
      'STRADA_NUMERATA_SENZA_CIVICO',
      'RIFERIMENTO_CHILOMETRICO'
    ].includes(analisi.stato)
  ) {
    return esito('FORMATO_STRADA_AMBIGUO');
  }

  // Non confondere SP10 con SP10 bis,
  // SP10 ter o altre varianti.

  if (
    /^(?:bis|ter|quater)\b/iu.test(
      analisi.denominazione ?? ''
    )
  ) {
    return esito('VARIANTE_REF_DA_VERIFICARE');
  }

  let risultato;

  try {
    risultato = await db.query(`
      SELECT
        comune,
        codice_istat_comune,
        nome,
        tags->>'ref' AS ref,
        tags->>'official_name' AS official_name,
        tags->>'alt_name' AS alt_name,
        COUNT(*)::int AS segmenti
      FROM public.territorial_osm_strade_attive
      WHERE codice_istat_comune = $1
        AND EXISTS (
          SELECT 1
          FROM regexp_split_to_table(
            COALESCE(tags->>'ref', ''),
            ';'
          ) AS riferimento(valore)
          WHERE upper(
            regexp_replace(
              riferimento.valore,
              '[[:space:].]',
              '',
              'g'
            )
          ) = $2
        )
      GROUP BY 1, 2, 3, 4, 5, 6
      ORDER BY nome
    `, [codice, analisi.ref]);

  } catch (errore) {
    if (errore.code === '42P01') {
      return esito('CATALOGO_NON_DISPONIBILE');
    }

    throw errore;
  }

  const candidati = risultato.rows;

  if (!candidati.length) {
    return esito('REF_NON_TROVATO');
  }

  if (
    candidati.some(c =>
      String(c.codice_istat_comune) !== codice
    )
  ) {
    return esito('TERRITORIO_NON_COMPATIBILE');
  }

  const segmenti = candidati.reduce(
    (totale, c) =>
      totale + Number(c.segmenti),
    0
  );

  return esito('REF_PRESENTE_NEL_COMUNE', {
    refConfermatoNelCatalogo: true,
    candidati,
    segmenti
  });
}
