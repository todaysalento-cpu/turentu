
import {
  normalizzaNomeStrada
} from './territorial-osm-street-search.service.js';

// NCC_CLASSIFICAZIONE_ALIAS_OSM_V293G4A

const FONTI = [
  'alt_name',
  'official_name',
  'short_name',
  'old_name'
];

const FONTI_FORTI = [
  'alt_name',
  'official_name'
];

function separaAlias(value) {
  if (typeof value !== 'string') return [];

  return value
    .split(';')
    .map(v => v.trim())
    .filter(Boolean);
}

export function classificaAliasStradaOsmNcc(
  strada,
  codiceIstatComune,
  rows
) {
  const chiave = normalizzaNomeStrada(
    strada ?? ''
  );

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
    !chiave ||
    !/^\d{6}$/.test(codice) ||
    !Array.isArray(rows)
  ) {
    return esito('INPUT_NON_VALIDO');
  }

  if (rows.some(r =>
    String(r?.codice_istat_comune ?? '') !== codice
  )) {
    return esito(
      'CATALOGO_TERRITORIALE_NON_COERENTE'
    );
  }

  const principali = new Map();
  const associazioni = new Map();

  for (const row of rows) {
    if (
      typeof row.nome !== 'string' ||
      !row.nome.trim()
    ) continue;

    const nome = row.nome.trim();
    const k = normalizzaNomeStrada(nome);

    if (k === chiave) {
      principali.set(k, nome);
    }

    for (const fonte of FONTI) {
      const aliases = separaAlias(row[fonte]);

      for (const alias of aliases) {
        if (
          normalizzaNomeStrada(alias) !== chiave
        ) continue;

        if (!associazioni.has(k)) {
          associazioni.set(k, {
            nome,
            fonti: new Set(),
            alias: new Set()
          });
        }

        const candidato = associazioni.get(k);

        candidato.fonti.add(fonte);
        candidato.alias.add(alias);
      }
    }
  }

  const evidenze = [
    ...associazioni.values()
  ].map(c => ({
    nome: c.nome,
    fonti: [...c.fonti],
    alias: [...c.alias]
  }));

  const candidati = evidenze.map(c => c.nome);

  const dati = {
    codiceIstatComune: codice,
    candidati,
    evidenze,
    nomiPrincipali: [...principali.values()]
  };

  if (associazioni.size > 1) {
    return esito('ALIAS_AMBIGUO', dati);
  }

  if (!associazioni.size) {
    if (principali.size) {
      return esito(
        'NOME_PRINCIPALE_PRESENTE',
        {
          ...dati,
          nome: principali.values().next().value
        }
      );
    }

    return esito('ALIAS_NON_TROVATO', dati);
  }

  const candidato = evidenze[0];

  const nomeCandidato = normalizzaNomeStrada(
    candidato.nome
  );

  const fonteForte = candidato.fonti.some(
    f => FONTI_FORTI.includes(f)
  );

  // Il nome richiesto esiste anche come
  // denominazione principale distinta.
  // Non fondere automaticamente le due strade.

  if (
    principali.size &&
    !principali.has(nomeCandidato)
  ) {
    return esito('ALIAS_CONFLITTO', {
      ...dati,
      candidatoAlias: candidato.nome,
      richiedeVerificaGeometrica: true
    });
  }

  if (fonteForte) {
    return esito(
      'ALIAS_DOCUMENTATO_UNIVOCO',
      {
        ...dati,
        nome: candidato.nome,
        richiedeVerificaGeometrica: true
      }
    );
  }

  if (candidato.fonti.includes('short_name')) {
    return esito(
      'ALIAS_ABBREVIATO',
      dati
    );
  }

  return esito('ALIAS_STORICO', dati);
}
