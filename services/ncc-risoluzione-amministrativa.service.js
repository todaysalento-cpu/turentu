
import {
  estraiComponentiTerritorialiNcc
} from './ncc-componenti-territoriali.service.js';

import {
  risolviRiferimentoNcc
} from './ncc-risoluzione-riferimento.service.js';

// NCC_RISOLUZIONE_AMMINISTRATIVA_V293E3C2

export async function risolviAmministrazioneNcc(
  db,
  indirizzo
) {
  const componenti =
    estraiComponentiTerritorialiNcc(indirizzo);

  const esito = (stato, extra = {}) => ({
    stato,
    valido: stato === 'TERRITORIO_RICONOSCIUTO',
    originale: componenti.originale,
    componenti,
    comune: null,
    localita: null,
    provincia: null,
    codiceIstatComune: null,
    puntoPrelievo: null,
    ...extra
  });

  if (componenti.stato !== 'COMPONENTI_ESTRATTE') {
    return esito(componenti.stato);
  }

  const gruppi = [];
  const noteResidue = [];

  const ambigui = new Set([
    'COLLISIONE_COMUNE_FRAZIONE',
    'FRAZIONE_AMBIGUA'
  ]);

  const vincoli = {
    provincia: componenti.provincia?.sigla
  };

  const riferimenti = [
    ...componenti.riferimentiTerritoriali.map(
      testo => ({ testo, parentetico: false })
    ),
    ...componenti.riferimentiParentetici.map(
      testo => ({ testo, parentetico: true })
    )
  ];

  for (const riferimento of riferimenti) {
    const r = await risolviRiferimentoNcc(
      db,
      riferimento.testo,
      vincoli
    );

    if (r.valido) {
      gruppi.push({
        riferimento,
        stato: r.stato,
        candidati: [r]
      });

    } else if (ambigui.has(r.stato)) {
      gruppi.push({
        riferimento,
        stato: r.stato,
        candidati: r.candidati
      });

    } else if (
      riferimento.parentetico &&
      r.stato === 'RIFERIMENTO_NON_TROVATO'
    ) {
      noteResidue.push(riferimento.testo);

    } else {
      return esito(r.stato, {
        riferimento: riferimento.testo,
        conflitto: r
      });
    }
  }

  if (!gruppi.length) {
    return esito('TERRITORIO_NON_RICONOSCIUTO');
  }

  // Intersezione dei territori compatibili.

  let codici = new Set(
    gruppi[0].candidati.map(
      c => c.codiceIstatComune
    )
  );

  for (const gruppo of gruppi.slice(1)) {
    const disponibili = new Set(
      gruppo.candidati.map(
        c => c.codiceIstatComune
      )
    );

    codici = new Set(
      [...codici].filter(
        codice => disponibili.has(codice)
      )
    );
  }

  if (!codici.size) {
    return esito('COMUNI_IN_CONFLITTO', {
      gruppi
    });
  }

  if (codici.size > 1) {
    return esito(
      gruppi.some(
        g => g.stato === 'COLLISIONE_COMUNE_FRAZIONE'
      )
        ? 'COLLISIONE_COMUNE_FRAZIONE'
        : 'FRAZIONE_AMBIGUA',
      { gruppi, codici: [...codici] }
    );
  }

  const codice = [...codici][0];
  const selezionati = [];

  // Conferma ogni riferimento nel territorio
  // risultante dall'intersezione.

  for (const gruppo of gruppi) {
    const candidati = gruppo.candidati.filter(
      c => c.codiceIstatComune === codice
    );

    if (candidati.length !== 1) {
      return esito('LOCALITA_AMBIGUA', {
        gruppo,
        candidati
      });
    }

    selezionati.push(candidati[0]);
  }

  const comuni = selezionati.filter(
    c => c.tipo === 'COMUNE'
  );

  const frazioni = selezionati.filter(
    c => c.tipo === 'FRAZIONE'
  );

  const localitaUniche = [
    ...new Map(
      frazioni.map(f => [f.localita.gid, f])
    ).values()
  ];

  if (localitaUniche.length > 1) {
    return esito('LOCALITA_IN_CONFLITTO', {
      candidati: localitaUniche
    });
  }

  const amministrazione =
    comuni[0] ?? localitaUniche[0];

  if (
    !amministrazione?.comune ||
    !amministrazione?.provincia
  ) {
    return esito('TERRITORIO_NON_VERIFICABILE');
  }

  return esito('TERRITORIO_RICONOSCIUTO', {
    comune: amministrazione.comune,
    provincia: amministrazione.provincia,
    codiceIstatComune: codice,
    localita: localitaUniche[0]?.localita ?? null,
    indirizzoBase: componenti.indirizzoBase,
    civico: componenti.civico,
    noteResidue,
    comuneEsplicito: comuni.length > 0
  });
}
