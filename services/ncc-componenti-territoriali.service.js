import {
  analizzaStradaNumerataNcc
} from './ncc-parser-strade-numerate.service.js';
import {
  analizzaIndirizzoNcc
} from './ncc-normalizzazione-indirizzi.service.js';

import {
  estraiProvinceNcc
} from './ncc-componenti-provinciali.service.js';

import {
  normalizzaLocalita
} from './ncc-locality-resolver.service.js';

// NCC_COMPONENTI_TERRITORIALI_V293F1

// NCC_COMPONENTI_STRADE_NUMERATE_V293F4D1

function estraiComponentiStradaNumerataNcc(
  segmenti,
  base
) {
  const primo = segmenti[0] ?? '';

  const iniziale =
    analizzaStradaNumerataNcc(primo);

  if (!iniziale.riconosciuta) {
    return null;
  }

  const territori = segmenti.slice(1);

  let indirizzoBase = primo;

  // Conserva il separatore tra codice
  // stradale e numero civico.

  const civicoSeparato =
    /^(?:(?:n\.?|n°|numero|civico)\s*)?\d+\s*[a-z]?(?:\/[a-z0-9]+)?$/iu;

  if (
    territori.length &&
    civicoSeparato.test(territori[0])
  ) {
    indirizzoBase += ', ' + territori.shift();
  }

  const stradaNumerata =
    analizzaStradaNumerataNcc(indirizzoBase);

  const risultato = {
    ...base,
    tipoIndirizzo: 'STRADA_NUMERATA',
    stradaNumerata,
    indirizzoBase,
    civico: stradaNumerata.civico,
    richiedeApprofondimento: true,
    autorizzaValidazioneAutomatica: false
  };

  if (
    ![
      'STRADA_NUMERATA_CON_CIVICO',
      'STRADA_NUMERATA_SENZA_CIVICO',
      'RIFERIMENTO_CHILOMETRICO'
    ].includes(stradaNumerata.stato)
  ) {
    return {
      ...risultato,
      stato: 'FORMATO_STRADA_NUMERATA_AMBIGUO'
    };
  }

  if (!territori.length) {
    return {
      ...risultato,
      stato: 'TERRITORIO_NON_SPECIFICATO'
    };
  }

  const esitoProvince =
    estraiProvinceNcc(territori);

  if (!esitoProvince.valido) {
    return {
      ...risultato,
      stato: esitoProvince.stato,
      esitoProvince
    };
  }

  const riferimentiUnici = [
    ...new Map(
      esitoProvince.territori.map(t => [
        normalizzaLocalita(t),
        t
      ])
    ).values()
  ];

  return {
    ...risultato,
    stato: 'COMPONENTI_ESTRATTE',
    provincia: esitoProvince.provincia,
    riferimentiTerritoriali: riferimentiUnici,
    riferimentiParentetici:
      esitoProvince.parentetici,
    analisiBase: {
      ...base.analisi,
      indirizzo: indirizzoBase,
      civico: stradaNumerata.civico,
      ambiguo: true
    }
  };
}

// NCC_COMPONENTI_POI_V293F5B

function estraiComponentiPoiNcc(segmenti, base) {
  const primo = segmenti[0] ?? '';

  const analisiPoi =
    analizzaIndirizzoNcc(primo);

  const nome = analisiPoi.puntoInteresse;

  if (
    !nome ||
    analisiPoi.civico ||
    analisiPoi.riferimentoStradaleSeparato
  ) {
    return null;
  }

  const risultato = {
    ...base,
    tipoIndirizzo: 'POI',
    nomePoi: nome,
    indirizzoBase: nome,
    civico: null,
    richiedeApprofondimento: true,
    autorizzaValidazioneAutomatica: false
  };

  if (
    analisiPoi.ambiguo ||
    base.analisi.ambiguo ||
    analisiPoi.alternative?.length ||
    base.analisi.alternative?.length ||
    analisiPoi.note?.length ||
    base.analisi.note?.length
  ) {
    return {
      ...risultato,
      stato: 'FORMATO_POI_AMBIGUO'
    };
  }

  const territori = segmenti.slice(1);

  if (!territori.length) {
    return {
      ...risultato,
      stato: 'TERRITORIO_NON_SPECIFICATO'
    };
  }

  const esitoProvince =
    estraiProvinceNcc(territori);

  if (!esitoProvince.valido) {
    return {
      ...risultato,
      stato: esitoProvince.stato,
      esitoProvince
    };
  }

  const riferimentiUnici = [
    ...new Map(
      esitoProvince.territori.map(t => [
        normalizzaLocalita(t),
        t
      ])
    ).values()
  ];

  if (!riferimentiUnici.length) {
    return {
      ...risultato,
      stato: 'TERRITORIO_NON_SPECIFICATO'
    };
  }

  return {
    ...risultato,
    stato: 'COMPONENTI_ESTRATTE',
    provincia: esitoProvince.provincia,
    riferimentiTerritoriali: riferimentiUnici,
    riferimentiParentetici:
      esitoProvince.parentetici,
    analisiBase: {
      ...analisiPoi,
      ambiguo: true
    }
  };
}

export function estraiComponentiTerritorialiNcc(value) {
  const originale = String(value ?? '').trim();
  const analisi = analizzaIndirizzoNcc(originale);

  const testo = originale
    .replace(/,\s*(?:Italia|Italy)$/i, '')
    .trim();

  const segmenti = testo
    .split(/,(?![^()]*\))/)
    .map(s => s.trim())
    .filter(Boolean);

  const primo = segmenti[0] ?? '';

  const prefissoStradale =
    /^(?:(?:DA|C\s*\/\s*O)\s+)?(?:via|viale|piazza|piazzetta|piazzale|corso|vico|vicolo|largo|contrada|strada)\s+/iu;

  // Riconosce anche le abbreviazioni gia gestite
  // dal normalizzatore principale.

  const primoNormalizzato =
    analizzaIndirizzoNcc(primo);

  const stradale =
    prefissoStradale.test(primo) ||
    prefissoStradale.test(
      primoNormalizzato.indirizzo ?? ''
    );

  const base = {
    originale,
    analisi,
    provincia: null,
    riferimentiTerritoriali: [],
    riferimentiParentetici: [],
    indirizzoBase: analisi.indirizzo,
    civico: analisi.civico,
    stato: 'FORMATO_NON_GESTITO'
  };
const componentiNumerate =
  estraiComponentiStradaNumerataNcc(
    segmenti,
    base
  );

if (componentiNumerate) {
  return componentiNumerate;
}

if (!stradale) {
  return (
    estraiComponentiPoiNcc(segmenti, base)
    ?? base
  );
}

if (segmenti.length < 2) {
  return base;
}
  let indirizzoBase = primo;

  const territori = segmenti.slice(1);

  const civicoPuro =
    /^\d+\s*[a-z]?(?:\/[a-z0-9]+)?$/i;

  const civicoConRiferimento =
    /^\d+\s*[a-z]?(?:\/[a-z0-9]+)?\s*(?:[-\u2013\u2014]\s*.+|\(.+\))$/iu;

  // Civico separato dalla strada con virgola.
  // Conserva eventuali note e riferimenti.

  if (territori.length) {
    const secondo = territori[0];

    if (
      civicoPuro.test(secondo) ||
      civicoConRiferimento.test(secondo)
    ) {
      indirizzoBase += ' ' + territori.shift();

    } else {
      // Civico seguito da un riferimento territoriale
      // ripetuto in un segmento successivo.

      const m = secondo.match(
        /^(\d+[a-z]?(?:\/[a-z0-9]+)?)\s+(.+)$/iu
      );

      if (m && analisi.civico) {
        const civico = m[1];
        const riferimento = m[2].trim();

        const ripetuto = territori
          .slice(1)
          .some(t =>
            normalizzaLocalita(t) ===
            normalizzaLocalita(riferimento)
          );

        if (
          ripetuto &&
          civico.toUpperCase() ===
            String(analisi.civico).toUpperCase()
        ) {
          indirizzoBase += ' ' + civico;
          territori.shift();
        }
      }
    }
  }

  const esitoProvince =
    estraiProvinceNcc(territori);

  if (!esitoProvince.valido) {
    return {
      ...base,
      stato: esitoProvince.stato,
      esitoProvince
    };
  }

  const riferimentiParentetici = [
    ...indirizzoBase.matchAll(/\(([^)]+)\)/g)
  ].map(m => m[1].trim());

  const analisiBase =
    analizzaIndirizzoNcc(indirizzoBase);

  // Non perdere informazioni di sicurezza
  // gia individuate nell'indirizzo originale.

  analisiBase.ambiguo = Boolean(
    analisiBase.ambiguo || analisi.ambiguo
  );

  analisiBase.note = [
    ...new Set([
      ...(analisiBase.note ?? []),
      ...(analisi.note ?? [])
    ])
  ];

  analisiBase.alternative = [
    ...new Set([
      ...(analisiBase.alternative ?? []),
      ...(analisi.alternative ?? [])
    ])
  ];

  if (!analisiBase.puntoInteresse) {
    analisiBase.puntoInteresse =
      analisi.puntoInteresse ?? null;
  }

  const riferimentiUnici = [
    ...new Map(
      esitoProvince.territori.map(t => [
        normalizzaLocalita(t),
        t
      ])
    ).values()
  ];

  return {
    ...base,
    stato: 'COMPONENTI_ESTRATTE',
    indirizzoBase: analisiBase.indirizzo,
    civico: analisiBase.civico,
    provincia: esitoProvince.provincia,
    riferimentiTerritoriali: riferimentiUnici,
    riferimentiParentetici: [
      ...new Set([
        ...riferimentiParentetici,
        ...esitoProvince.parentetici
      ])
    ],
    analisiBase
  };
}
