
import {
  risolviComuneNcc
} from './ncc-risoluzione-comune.service.js';

import {
  risolviFrazioneNcc
} from './ncc-risoluzione-frazione.service.js';

import { riconosciProvinciaNcc, provinciaDaCodiceNcc } from './ncc-catalogo-province.service.js';

import { estraiSuffissoProvincialeNcc } from './ncc-suffisso-provinciale.service.js';

// NCC_RISOLUZIONE_RIFERIMENTO_V293E3B

export async function risolviRiferimentoNcc(
  db,
  input,
  options = {}
) {
  const comune = await risolviComuneNcc(db, input);

  const frazione = await risolviFrazioneNcc(
    db,
    input
  );

  const esito = (stato, extra = {}) => ({
    stato,
    valido: [
      'COMUNE_RICONOSCIUTO',
      'FRAZIONE_RICONOSCIUTA'
    ].includes(stato),
    originale: input,
    comune: null,
    localita: null,
    codiceIstatComune: null,
    provincia: null,
    puntoPrelievo: null,
    ...extra
  });

  // NCC_RIFERIMENTO_V293E5B
  const suffisso = estraiSuffissoProvincialeNcc(input);
  if (suffisso.suffissoRilevato) {
    const comuneEsatto = comune.valido && !comune.provinciaEsplicita;
    const frazioneEsatta = frazione.valido || frazione.stato === 'FRAZIONE_AMBIGUA';
    if (!comuneEsatto && !frazioneEsatta) {
      const vincolo = options.provincia ? riconosciProvinciaNcc(options.provincia) : null;
      if (options.provincia && !vincolo) {
        return esito('PROVINCIA_NON_VERIFICABILE');
      }
      if (vincolo && vincolo.codice !== suffisso.provincia.codice) {
        return esito('PROVINCE_IN_CONFLITTO');
      }
      return risolviRiferimentoNcc(db, suffisso.riferimento, {
        ...options,
        provincia: suffisso.provincia.sigla
      });
    }
  }

  if (
    !comune.valido &&
    comune.stato !== 'COMUNE_NON_TROVATO'
  ) {
    return esito(comune.stato, {
      dettaglio: comune
    });
  }

  let candidati = [];

  if (comune.valido) {
    candidati.push({
      tipo: 'COMUNE',
      comune: comune.comune,
      codiceIstatComune: comune.codiceIstatComune,
      provincia: comune.provincia,
      localita: null
    });
  }

  const localita = frazione.valido
    ? [frazione.localita]
    : frazione.candidati ?? [];

  for (const l of localita) {
    candidati.push({
      tipo: 'FRAZIONE',
      comune: l.comune.nome,
      codiceIstatComune: l.codiceIstatComune,
      provincia: provinciaDaCodiceNcc(String(l.codiceIstatComune).slice(0,3)),
      localita: l
    });
  }

  if (!candidati.length) {
    return esito('RIFERIMENTO_NON_TROVATO');
  }

  const originali = [...candidati];

  if (options.comune) {
    const vincolo = await risolviComuneNcc(
      db,
      options.comune
    );

    if (!vincolo.valido) {
      return esito(vincolo.stato);
    }

    candidati = candidati.filter(c =>
      c.codiceIstatComune ===
        vincolo.codiceIstatComune
    );

    if (!candidati.length) {
      return esito('COMUNE_NON_COMPATIBILE', {
        candidati: originali
      });
    }
  }

  // NCC_V293E3C_VINCOLO_PROVINCIA
  if (options.provincia) {
    const provincia = riconosciProvinciaNcc(options.provincia);
    if (!provincia) {
      return esito('PROVINCIA_NON_VERIFICABILE');
    }
    const prima = [...candidati];
    candidati = candidati.filter(c =>
      c.provincia?.codice === provincia.codice
    );
    if (!candidati.length) {
      return esito('PROVINCIA_NON_COMPATIBILE', { candidati: prima });
    }
  }

  if (candidati.length > 1) {
    const tipi = new Set(
      candidati.map(c => c.tipo)
    );

    return esito(
      tipi.size > 1
        ? 'COLLISIONE_COMUNE_FRAZIONE'
        : 'FRAZIONE_AMBIGUA',
      { candidati }
    );
  }

  const scelto = candidati[0];

  if (scelto.tipo === 'COMUNE') {
    return esito('COMUNE_RICONOSCIUTO', scelto);
  }

  const conferma = await risolviFrazioneNcc(
    db,
    input,
    { comune: scelto.comune }
  );

  if (!conferma.valido) {
    return esito(conferma.stato, {
      dettaglio: conferma
    });
  }

  return esito('FRAZIONE_RICONOSCIUTA', {
    tipo: 'FRAZIONE',
    comune: conferma.comune,
    localita: conferma.localita,
    codiceIstatComune:
      conferma.codiceIstatComune,
    provincia: conferma.provincia
  });
}
