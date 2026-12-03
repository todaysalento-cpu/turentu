
import {
  normalizzaNomeStrada
} from './territorial-osm-street-search.service.js';

// NCC_CONTINUITA_STRADE_OSM_V293G6C

const LIMITE = 2000;

export async function verificaContinuitaStradeOsmNcc(
  db,
  stradaA,
  stradaB,
  codiceIstatComune
) {
  const codice = String(codiceIstatComune ?? '');
  const a = normalizzaNomeStrada(stradaA ?? '');
  const b = normalizzaNomeStrada(stradaB ?? '');

  const esito = (stato, extra = {}) => ({
    stato,
    valido: false,
    continuitaConfermata: false,
    componenti: 0,
    segmenti: 0,
    gruppi: [],
    autorizzaValidazioneAutomatica: false,
    puntoPrelievo: null,
    ...extra
  });

  if (
    !a || !b || a === b ||
    !/^\d{6}$/.test(codice)
  ) {
    return esito('INPUT_NON_VALIDO');
  }

  let rows;

  try {
    ({ rows } = await db.query(
      `WITH s AS (
         SELECT id, osm_way_id, nome,
                nome_normalizzato, geom
         FROM public.territorial_osm_strade_attive
         WHERE codice_istat_comune = $1
           AND nome_normalizzato IN ($2, $3)
         LIMIT $4
       ),
       controllo AS (
         SELECT
           COUNT(*)::int AS totale,
           COUNT(*) FILTER (
             WHERE geom IS NULL
                OR ST_IsEmpty(geom)
                OR NOT ST_IsValid(geom)
                OR ST_GeometryType(geom)
                   NOT IN (
                     'ST_LineString',
                     'ST_MultiLineString'
                   )
           )::int AS non_validi,
           COUNT(DISTINCT nome_normalizzato)::int
             AS denominazioni
         FROM s
       ),
       g AS (
         SELECT id, osm_way_id, nome,
                nome_normalizzato,
                ST_ClusterDBSCAN(
                  ST_Transform(geom,32633),
                  eps := 0,
                  minpoints := 1
                ) OVER (ORDER BY id) AS gruppo
         FROM s
         WHERE (
           SELECT non_validi = 0
              AND totale <= $5
           FROM controllo
         )
       ),
       aggregati AS (
         SELECT gruppo,
                COUNT(*)::int AS segmenti,
                array_agg(DISTINCT nome)
                  AS denominazioni,
                array_agg(DISTINCT nome_normalizzato)
                  AS chiavi
         FROM g
         GROUP BY gruppo
       )
       SELECT controllo.*,
              COALESCE(
                (SELECT jsonb_agg(
                  to_jsonb(aggregati)
                  ORDER BY gruppo
                ) FROM aggregati),
                '[]'::jsonb
              ) AS gruppi
       FROM controllo`,
      [codice, a, b, LIMITE + 1, LIMITE]
    ));
  } catch (errore) {
    if (
      ['42P01', '42703', '42883']
        .includes(errore?.code)
    ) {
      return esito(
        'CATALOGO_GEOMETRICO_NON_DISPONIBILE'
      );
    }

    throw errore;
  }

  const r = rows[0];

  if (!r || !r.totale) {
    return esito('STRADE_NON_TROVATE');
  }

  if (r.totale > LIMITE) {
    return esito('LIMITE_SEGMENTI_SUPERATO');
  }

  if (r.non_validi > 0) {
    return esito('GEOMETRIE_NON_VALIDE', {
      segmenti: r.totale,
      geometrieNonValide: r.non_validi
    });
  }

  const gruppi = r.gruppi;

  const dati = {
    codiceIstatComune: codice,
    componenti: gruppi.length,
    segmenti: r.totale,
    denominazioniPresenti: r.denominazioni,
    gruppi
  };

  if (r.denominazioni !== 2) {
    return esito(
      'CONTINUITA_NON_VERIFICABILE',
      dati
    );
  }

  if (
    gruppi.length === 1 &&
    gruppi[0].chiavi.includes(a) &&
    gruppi[0].chiavi.includes(b)
  ) {
    return esito(
      'CONTINUITA_GEOMETRICA_CONFERMATA',
      {
        ...dati,
        continuitaConfermata: true
      }
    );
  }

  const contattoParziale = gruppi.some(
    g => g.chiavi.includes(a) &&
         g.chiavi.includes(b)
  );

  return esito(
    contattoParziale
      ? 'CONTINUITA_GEOMETRICA_PARZIALE'
      : 'STRADE_GEOMETRICAMENTE_SEPARATE',
    dati
  );
}
