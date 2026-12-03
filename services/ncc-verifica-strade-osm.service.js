
import { classificaNomiStradaNcc } from './ncc-espansione-strade.service.js';
import { normalizzaNomeStrada } from './territorial-osm-street-search.service.js';
import { verificaEquivalenzaAliasOsmNcc } from './ncc-equivalenza-alias-osm.service.js';

// NCC_VERIFICA_STRADE_OSM_V293C3B

export async function verificaStradaOsmNcc(db, strada, comune) {
  const esito = stato => ({
    stato,
    nome: null,
    candidati: []
  });

  const tipo = normalizzaNomeStrada(strada).split(' ')[0];

  if (!comune || !strada || !tipo) {
    return esito('NON_TROVATO');
  }

  let rows;

  try {
    ({ rows } = await db.query(
      'SELECT DISTINCT nome, codice_istat_comune FROM public.territorial_osm_strade_attive WHERE lower(comune) = lower($1) AND nome_normalizzato LIKE $2 LIMIT 5001',
      [comune, tipo + ' %']
    ));
  } catch (error) {
    if (error?.code === '42P01') {
      return esito('CATALOGO_NON_DISPONIBILE');
    }
    throw error;
  }

  if (!rows.length) {
    return esito('NON_TROVATO');
  }

  if (
    rows.length > 5000 ||
    rows.some(r => !r.codice_istat_comune) ||
    new Set(rows.map(r => r.codice_istat_comune)).size !== 1
  ) {
    return esito('CATALOGO_NON_UNIVOCO');
  }

  return {
    ...classificaNomiStradaNcc(
      strada,
      rows.map(r => r.nome)
    ),
    codiceIstatComune: rows[0].codice_istat_comune
  };
}

// NCC_VERIFICA_INCROCIATA_V293C3C2
// NCC_ALIAS_DIAGNOSTICO_V293G8B

export async function verificaCorrispondenzaStradeOsmNcc(
  db,
  richiesta,
  restituita,
  comune,
  opzioni = {}
) {
  const x = await verificaStradaOsmNcc(
    db, richiesta, comune
  );

  const y = await verificaStradaOsmNcc(
    db, restituita, comune
  );

  const diretta = classificaNomiStradaNcc(
    richiesta, [restituita]
  );

  const inversa = classificaNomiStradaNcc(
    restituita, [richiesta]
  );

  const stati = [
    'NOME_ESATTO',
    'COMPATIBILE_UNIVOCO'
  ];

  const compatibili =
    stati.includes(diretta.stato) ||
    stati.includes(inversa.stato);

  const valido = Boolean(
    compatibili &&
    stati.includes(x.stato) &&
    stati.includes(y.stato) &&
    x.nome &&
    y.nome &&
    x.codiceIstatComune &&
    x.codiceIstatComune === y.codiceIstatComune &&
    normalizzaNomeStrada(x.nome) ===
      normalizzaNomeStrada(y.nome)
  );

  const risultato = {
    valido,
    richiesto: x,
    restituito: y,
    compatibili,
    motivo: valido
      ? 'NOME_CONFERMATO_OSM'
      : 'CORRISPONDENZA_OSM_NON_CONFERMATA'
  };

  // Nessuna modifica al comportamento preesistente.

  if (opzioni.verificaAlias !== true) {
    return risultato;
  }

  const diagnostica = (stato, extra = {}) => ({
    ...risultato,
    diagnosticaAlias: {
      stato,
      autorizzaValidazioneAutomatica: false,
      puntoPrelievo: null,
      ...extra
    }
  });

  if (valido) {
    return diagnostica(
      'VERIFICA_ALIAS_NON_NECESSARIA'
    );
  }

  if (
    normalizzaNomeStrada(richiesta) ===
    normalizzaNomeStrada(restituita)
  ) {
    return diagnostica(
      'DENOMINAZIONI_IDENTICHE'
    );
  }

  const statiNonVerificabili = [
    'CATALOGO_NON_DISPONIBILE',
    'CATALOGO_NON_UNIVOCO',
    'AMBIGUO'
  ];

  if (
    statiNonVerificabili.includes(x.stato) ||
    statiNonVerificabili.includes(y.stato)
  ) {
    return diagnostica(
      'VERIFICA_ALIAS_SOSPESA'
    );
  }

  const codice = String(
    opzioni.codiceIstatComune ?? ''
  );

  if (
    !/^\d{6}$/.test(codice) ||
    (!x.codiceIstatComune && !y.codiceIstatComune) ||
    (x.codiceIstatComune &&
      x.codiceIstatComune !== codice) ||
    (y.codiceIstatComune &&
      y.codiceIstatComune !== codice)
  ) {
    return diagnostica(
      'TERRITORIO_ALIAS_NON_VERIFICABILE'
    );
  }

  const alias = await verificaEquivalenzaAliasOsmNcc(
    db,
    richiesta,
    restituita,
    codice
  );

  return diagnostica(alias.stato, {
    evidenza: alias,
    equivalenzaDocumentata:
      alias.equivalenzaDocumentata === true,
    continuitaConfermata:
      alias.continuitaConfermata === true
  });
}
