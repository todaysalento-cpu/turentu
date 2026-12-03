
import {
  verificaTerritorioCondivisoNcc
} from './ncc-verifica-territoriale-condivisa.service.js';

import {
  valutaSicurezzaIndirizzoNcc
} from './ncc-sicurezza-indirizzo.service.js';

import {
  analizzaIndirizzoNcc
} from './ncc-normalizzazione-indirizzi.service.js';

import {
  risolviComuneNcc
} from './ncc-risoluzione-comune.service.js';

// NCC_SICUREZZA_RIUSO_V294A643

export async function verificaRiusoAutomaticoNcc(
  db,
  {
    indirizzo,
    lat,
    lon,
    stato,
    fonte,
    geoScadeIl,
    comuneAtteso = null,
    posizioneIndicativa = false
  },
  {
    guard = null,
    adesso = Date.now(),
    orologio = Date.now
  } = {}
) {
  const esito = (motivo, extra = {}) => ({
    valido: false,
    motivo,
    ...extra
  });

  guard?.verifica();

  if (stato !== 'VALIDATO_AUTO') {
    return esito('STATO_NON_AUTOMATICO');
  }

  if (!fonte || fonte === 'OPENSTREETMAP_TERMINAL') {
    return esito('FONTE_NON_RIUTILIZZABILE');
  }

  if (posizioneIndicativa === true) {
    return esito('POSIZIONE_INDICATIVA');
  }

  if (!(Date.parse(geoScadeIl) > adesso)) {
    return esito('COORDINATE_SCADUTE');
  }

  const territorio = await verificaTerritorioCondivisoNcc(
    db,
    { indirizzo, lat, lon },
    { guard }
  );

  guard?.verifica();

  if (territorio.valido !== true) {
    return esito(territorio.stato, { territorio });
  }

  const amministrazione = territorio.amministrazione;

  const sicurezza = valutaSicurezzaIndirizzoNcc({
    originale: indirizzo,
    analisi: analizzaIndirizzoNcc(indirizzo),
    amministrazione,
    usaAmministrazione: true
  });

  if (sicurezza.contieneAmbiguita) {
    return esito(
      'INDIRIZZO_CON_NOTE_O_ALTERNATIVE',
      { territorio }
    );
  }

  if (sicurezza.strutturaDaConfermare) {
    return esito(
      'STRUTTURA_DA_CONFERMARE',
      { territorio }
    );
  }

  if (amministrazione.componenti?.tipoIndirizzo) {
    return esito(
      'TIPO_INDIRIZZO_DA_RIVALUTARE',
      { territorio }
    );
  }

  if (!amministrazione.civico) {
    return esito(
      'CIVICO_MANCANTE',
      { territorio }
    );
  }

  if (comuneAtteso) {
    try {
      const esplicito = guard
        ? await guard.attendi(
            () => risolviComuneNcc(db, comuneAtteso)
          )
        : await risolviComuneNcc(db, comuneAtteso);

      guard?.verifica();

      if (
        esplicito.valido !== true ||
        String(esplicito.codiceIstatComune) !==
          String(territorio.codiceIstatComune)
      ) {
        return esito(
          'COMUNE_ESPLICITO_NON_COMPATIBILE',
          { territorio }
        );
      }

    } catch {
      guard?.verifica();

      return esito(
        'CATALOGO_TERRITORIALE_NON_DISPONIBILE',
        { territorio }
      );
    }
  }

  guard?.verifica();

  // NCC_SCADENZA_POST_VERIFICA_V294A648B92
  if (!(Date.parse(geoScadeIl) > Math.max(adesso, orologio()))) {
    return esito('COORDINATE_SCADUTE', { territorio });
  }

  return {
    valido: true,
    motivo: 'RIUSO_TERRITORIALE_CONFERMATO',
    territorio
  };
}

// NCC_SICUREZZA_CACHE_SESSIONE_V294A646D

export async function verificaRiusoCacheNcc(
  db,
  indirizzo,
  risultato,
  {
    guard,
    adesso = Date.now(),
    orologio = Date.now
  } = {}
) {
  if (!guard) {
    return {
      valido: false,
      motivo: 'SESSIONE_NON_VERIFICABILE'
    };
  }

  guard.verifica();

  if (
    risultato?.valido !== true ||
    risultato.stato !== 'VALIDATO_AUTO'
  ) {
    return {
      valido: false,
      motivo: 'ESITO_NON_AUTOMATICO'
    };
  }

  const punto = risultato.punto ?? {};

  const posizioneIndicativa =
    risultato.posizioneIndicativa === true ||
    punto.posizioneIndicativa === true;

  // NCC_CACHE_SCADENZA_OBBLIGATORIA_V294A648B8
  const geoScadeIl = risultato.geoScadeIl;

  if (geoScadeIl == null) {
    return {
      valido: false,
      motivo: 'SCADENZA_GEOGRAFICA_MANCANTE'
    };
  }

  const verifica = await verificaRiusoAutomaticoNcc(
    db,
    {
      indirizzo,
      lat: risultato.lat ?? punto.lat,
      lon: risultato.lon ?? punto.lon,
      stato: risultato.stato,
      fonte: risultato.fonte ?? punto.fonte,
      geoScadeIl,
      comuneAtteso: risultato.comuneAtteso ?? null,
      posizioneIndicativa
    },
    { guard, adesso, orologio }
  );

  guard.verifica();

  return verifica;
}

// NCC_SCADENZA_PRIMA_ELABORAZIONE_V294A648B2
export function assegnaScadenzaGeograficaNcc(risultato, adesso = Date.now()) {
  if (risultato?.valido !== true) return risultato;
  if (risultato.stato !== 'VALIDATO_AUTO') return risultato;
  const fonte = risultato.fonte ?? risultato.punto?.fonte;
  if (!fonte) return risultato;
  if (fonte === 'OPENSTREETMAP_TERMINAL') return risultato;
  if (risultato.geoScadeIl != null) return risultato;
  if (risultato.riutilizzato === true) return risultato;
  return {
    ...risultato,
    geoScadeIl: new Date(adesso + 24 * 60 * 60 * 1000).toISOString()
  };
}
