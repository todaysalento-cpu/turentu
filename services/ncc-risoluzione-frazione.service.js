
import {
  normalizzaLocalita,
  riconosciLocalita,
  cercaAliasLocalita
} from './ncc-locality-resolver.service.js';

import {
  risolviComuneNcc
} from './ncc-risoluzione-comune.service.js';

import {
  provinciaDaCodiceNcc,
  riconosciProvinciaNcc
} from './ncc-catalogo-province.service.js';

// NCC_RISOLUZIONE_FRAZIONE_V293D6C

export async function risolviFrazioneNcc(
  db,
  input,
  options = {}
) {
  const testo = normalizzaLocalita(input);

  const esito = (stato, extra = {}) => ({
    stato,
    valido: stato === 'FRAZIONE_RICONOSCIUTA',
    originale: input,
    localita: null,
    comune: null,
    codiceIstatComune: null,
    provincia: null,
    puntoPrelievo: null,
    ...extra
  });

  if (!testo) {
    return esito('FRAZIONE_NON_TROVATA');
  }

  const risultato = await riconosciLocalita(db, input, { soloEsatta: true });

  const candidati = risultato.localita
    ? [risultato.localita]
    : risultato.candidati ?? [];

  // Accetta soltanto nomi ufficiali esatti.
  // Non accetta corrispondenze parziali nell'indirizzo.

  const aliasEsatti = await cercaAliasLocalita(db, input);
  const gidAlias = new Set(aliasEsatti.map(c => c.gid));
  const esatti = [...new Map([...candidati, ...aliasEsatti].filter(c =>
    (normalizzaLocalita(c.nome) === testo || gidAlias.has(c.gid)) &&
    c.comune?.nome &&
    c.codiceIstatComune &&
    normalizzaLocalita(c.nome) !== normalizzaLocalita(c.comune.nome)
  ).map(c => [c.gid, c])).values()];

  if (!esatti.length) {
    return esito('FRAZIONE_NON_TROVATA');
  }

  let compatibili = esatti;

  if (options.comune) {
    const comune = await risolviComuneNcc(
      db,
      options.comune
    );

    if (!comune.valido) {
      return esito(comune.stato, {
        candidati: esatti
      });
    }

    compatibili = compatibili.filter(c =>
      c.codiceIstatComune === comune.codiceIstatComune
    );

    if (!compatibili.length) {
      return esito('COMUNE_NON_COMPATIBILE', {
        comuneRichiesto: comune.comune,
        candidati: esatti
      });
    }
  }

  if (options.provincia) {
    const provincia = riconosciProvinciaNcc(
      options.provincia
    );

    if (!provincia) {
      return esito('PROVINCIA_NON_VERIFICABILE');
    }

    compatibili = compatibili.filter(c =>
      Number(c.codiceIstatComune.slice(0, 3)) ===
        provincia.codice
    );

    if (!compatibili.length) {
      return esito('PROVINCIA_NON_COMPATIBILE', {
        provinciaRichiesta: provincia,
        candidati: esatti
      });
    }
  }

  if (compatibili.length !== 1) {
    return esito('FRAZIONE_AMBIGUA', {
      candidati: compatibili
    });
  }

  const localita = compatibili[0];

  return esito('FRAZIONE_RICONOSCIUTA', {
    localita,
    comune: localita.comune.nome,
    codiceIstatComune: localita.codiceIstatComune,
    provincia: provinciaDaCodiceNcc(
      localita.codiceIstatComune.slice(0, 3)
    )
  });
}
