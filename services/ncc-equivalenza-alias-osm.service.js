
import {
  verificaAliasStradaOsmNcc
} from './ncc-verifica-alias-osm.service.js';

import {
  verificaAliasIndicizzatiNcc
} from './ncc-ricerca-alias-indicizzati.service.js';

import {
  verificaContinuitaStradeOsmNcc
} from './ncc-continuita-strade-osm.service.js';

import {
  normalizzaNomeStrada
} from './territorial-osm-street-search.service.js';

// NCC_EQUIVALENZA_ALIAS_OSM_V293G9G

export async function verificaEquivalenzaAliasOsmNcc(
  db,
  stradaA,
  stradaB,
  codiceIstatComune
) {
  const codice = String(codiceIstatComune ?? '');

  const esito = (stato, extra = {}) => ({
    stato,
    valido: false,
    equivalenzaDocumentata: false,
    continuitaConfermata: false,
    richiedeApprofondimento: true,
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

  // V293G9G: ricerca indicizzata con una sola interrogazione.
  const ricerca = await verificaAliasIndicizzatiNcc(
    db,
    stradaA,
    stradaB,
    codice
  );

  let x;
  let y;
  let strategiaRicerca;

  if (
    ricerca.stato === 'RICERCA_INDICIZZATA_COMPLETATA'
  ) {
    x = ricerca.richiesto;
    y = ricerca.restituito;
    strategiaRicerca = 'INDICE_ALIAS';

  } else if (
    ricerca.stato === 'CATALOGO_ALIAS_NON_DISPONIBILE'
  ) {
    // Fallback esclusivamente se la struttura indicizzata
    // non è disponibile.
    x = await verificaAliasStradaOsmNcc(
      db,
      stradaA,
      codice
    );

    y = await verificaAliasStradaOsmNcc(
      db,
      stradaB,
      codice
    );

    strategiaRicerca = 'LEGACY_FALLBACK';

  } else {
    // Non trasformare anomalie o incongruenze del catalogo
    // in verifiche positive.
    return esito(ricerca.stato, {
      codiceIstatComune: codice,
      dettaglioIndicizzato: ricerca
    });
  }

  const dati = {
    codiceIstatComune: codice,
    aliasA: x,
    aliasB: y,
    strategiaRicerca
  };

  const statiAmmessi = [
    'ALIAS_DOCUMENTATO_UNIVOCO',
    'ALIAS_CONFLITTO',
    'NOME_PRINCIPALE_PRESENTE',
    'ALIAS_NON_TROVATO',
    'ALIAS_STORICO',
    'ALIAS_ABBREVIATO',
    'ALIAS_AMBIGUO'
  ];

  if (
    !x ||
    !y ||
    !statiAmmessi.includes(x.stato) ||
    !statiAmmessi.includes(y.stato)
  ) {
    return esito(
      'CATALOGO_ALIAS_NON_VERIFICABILE',
      dati
    );
  }

  if (
    x.stato === 'ALIAS_AMBIGUO' ||
    y.stato === 'ALIAS_AMBIGUO'
  ) {
    return esito('ALIAS_AMBIGUO', dati);
  }

  function documentato(r, atteso) {
    return r.evidenze.some(e =>
      normalizzaNomeStrada(e.nome) === atteso &&
      e.fonti.some(f =>
        ['alt_name', 'official_name'].includes(f)
      )
    );
  }

  const diretta = documentato(x, b);
  const inversa = documentato(y, a);

  const conflittoEstraneo = (r, atteso) =>
    r.evidenze.some(e =>
      normalizzaNomeStrada(e.nome) !== atteso
    );

  if (
    conflittoEstraneo(x, b) ||
    conflittoEstraneo(y, a)
  ) {
    return esito(
      'ALIAS_CONFLITTO_NON_RISOLTO',
      dati
    );
  }

  if (!diretta && !inversa) {
    return esito(
      'EQUIVALENZA_NON_DOCUMENTATA',
      dati
    );
  }

  // La verifica geometrica rimane invariata.
  const geometria =
    await verificaContinuitaStradeOsmNcc(
      db,
      stradaA,
      stradaB,
      codice
    );

  const dettaglio = {
    ...dati,
    geometria,
    equivalenzaDocumentata: true
  };

  if (
    geometria.stato ===
      'CONTINUITA_GEOMETRICA_CONFERMATA' &&
    geometria.continuitaConfermata === true
  ) {
    return esito(
      'ALIAS_CONTINUITA_GEOMETRICA',
      {
        ...dettaglio,
        continuitaConfermata: true
      }
    );
  }

  if (
    geometria.stato ===
      'CONTINUITA_NON_VERIFICABILE'
  ) {
    return esito(
      'ALIAS_DOCUMENTATO_GEOMETRIA_NON_VERIFICABILE',
      dettaglio
    );
  }

  if ([
    'CONTINUITA_GEOMETRICA_PARZIALE',
    'STRADE_GEOMETRICAMENTE_SEPARATE'
  ].includes(geometria.stato)) {
    return esito(
      'ALIAS_CONFLITTO_GEOMETRICO',
      dettaglio
    );
  }

  return esito(
    'ALIAS_VERIFICA_GEOMETRICA_SOSPESA',
    dettaglio
  );
}
