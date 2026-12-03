
import assert from 'node:assert/strict';

import {
  creaGeografiaGuardNcc
} from '../services/ncc-geografia-guard.service.js';

import {
  creaGeocodingNcc
} from '../services/ncc-geocoding.service.js';

import {
  creaValidazioneGeograficaNcc
} from '../services/ncc-validazione-geografica.service.js';

import {
  creaGeografiaSimulazioneNcc
} from '../services/ncc-geografia-simulazione.service.js';

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

const db = {
  async query() {
    throw new Error('QUERY DB REALE NON CONSENTITA');
  }
};

function aeroporto(codice = 'BDS') {
  return {
    valido: false,
    stato: 'DA_VERIFICARE',
    motivo: 'PUNTO_NON_DISPONIBILE',
    luogo: {
      categoria: 'AEROPORTO',
      codice_iata: codice,
      comune: 'Brindisi'
    }
  };
}

function ambiente(opzioni = {}) {

  const controller = new AbortController();

  const stats = {
    catalogo: 0,
    geocoder: 0,
    aeroporti: 0,
    http: 0,
    abortHttp: 0
  };

  const guard = creaGeografiaGuardNcc({
    signal: controller.signal,
    limits: opzioni.limits
  });

  const geocoder = {
    guard,

    async validaPunto() {

      stats.geocoder++;

      if (opzioni.geocoder) {
        return opzioni.geocoder();
      }

      return {
        valido: false,
        stato: 'NON_TROVATO'
      };
    }
  };

  const validatore = creaValidazioneGeograficaNcc(
    db,
    {
      guard,
      geocoder,

      catalogo: async (...args) => {

        stats.catalogo++;

        if (opzioni.catalogo) {
          return opzioni.catalogo(...args);
        }

        return {
          valido: false,
          stato: 'NON_TROVATO'
        };
      }
    }
  );

  const geografia = creaGeografiaSimulazioneNcc(
    db,
    {
      guard,
      validatore:
        opzioni.validatore ?? validatore,

      cercaTerminale: opzioni.cercaTerminale ?? (async () => null),

      locate: async (nome, { signal }) => {

        stats.aeroporti++;

        if (opzioni.locate) {
          return opzioni.locate(
            nome,
            signal,
            stats
          );
        }

        return {
          lat: 40.65,
          lon: 17.95
        };
      },

      verificaComune: async () => ({
        valido: true
      })
    }
  );

  return {
    controller,
    guard,
    geocoder,
    validatore,
    geografia,
    stats
  };
}

async function attendi(fn, ms = 2000) {

  const fine = performance.now() + ms;

  while (!fn()) {

    if (performance.now() >= fine) {
      throw new Error('TIMEOUT TEST');
    }

    await sleep(5);
  }
}

async function entro(promise, ms = 2000) {

  let timer;

  try {

    return await Promise.race([
      promise,

      new Promise((_, reject) => {

        timer = setTimeout(
          () => reject(
            new Error('OPERAZIONE NON INTERROTTA')
          ),
          ms
        );
      })
    ]);

  } finally {

    clearTimeout(timer);
  }
}

try {

  // TEST 1: istanza condivisa.

  {
    const a = ambiente();

    const geocoderReale = creaGeocodingNcc(
      db,
      {
        guard: a.guard,
        apiKey: 'TEST_ONLY',

        fetchImpl: async () => {
          throw new Error('HTTP NON PREVISTO');
        }
      }
    );

    assert.equal(
      geocoderReale.guard,
      a.guard
    );

    assert.equal(
      a.validatore.guard,
      a.guard
    );

    assert.equal(
      a.geografia.guard,
      a.guard
    );

    a.guard.interrompi();

    console.log(
      'TEST 1: GUARD CONDIVISO OK'
    );
  }

  // TEST 2: catalogo senza consumo Google.

  {
    const a = ambiente({

      catalogo: async () => ({
        valido: true,
        stato: 'VALIDATO_CATALOGO',
        luogo: { id: 1 },
        punto: {
          id: 10,
          lat: 40.35,
          lon: 18.17
        }
      })
    });

    const r = await a.geografia.validaPunto(
      'Lecce',
      'origine'
    );

    assert.equal(r.valido, true);

    assert.equal(
      r.utilizzabileSimulazione,
      true
    );

    assert.equal(a.stats.geocoder, 0);

    assert.equal(
      a.guard.diagnostica().geocoding,
      0
    );

    assert.equal(
      a.guard.diagnostica().places,
      0
    );

    a.guard.interrompi();

    console.log(
      'TEST 2: CATALOGO SENZA CONSUMO GOOGLE OK'
    );
  }

  // TEST 3: fallback aeroportuale.

  {
    const a = ambiente({

      validatore: {
        validaPunto: async () => aeroporto()
      }
    });

    const r = await a.geografia.validaPunto(
      'Aeroporto Brindisi',
      'destinazione'
    );

    assert.equal(r.indicativo, true);

    assert.equal(
      r.utilizzabileSimulazione,
      true
    );

    assert.equal(r.approvabile, false);

    assert.equal(a.stats.aeroporti, 1);

    assert.equal(
      a.guard.diagnostica().geocoding,
      1
    );

    assert.equal(
      a.guard.diagnostica().aeroporti,
      1
    );

    a.guard.interrompi();

    console.log(
      'TEST 3: AEROPORTO NEL BUDGET OK'
    );
  }

  // TEST 4: budget condiviso esaurito.

  {
    const a = ambiente({

      limits: {
        maxGeocoding: 1
      },

      validatore: {
        validaPunto: async () => aeroporto()
      }
    });

    assert.equal(
      a.guard.riserva('GEOCODING'),
      true
    );

    const r = await a.geografia.validaPunto(
      'Aeroporto Brindisi',
      'destinazione'
    );

    assert.equal(
      r.utilizzabileSimulazione,
      false
    );

    assert.equal(a.stats.aeroporti, 0);

    assert.equal(
      a.guard.diagnostica().geocoding,
      1
    );

    a.guard.interrompi();

    console.log(
      'TEST 4: AEROPORTO BLOCCATO DAL BUDGET OK'
    );
  }

  // TEST 5: cache aeroportuale.

  {
    const a = ambiente({

      validatore: {
        validaPunto: async () => aeroporto()
      }
    });

    const risultati = await Promise.all(
      Array.from(
        { length: 20 },
        () => a.geografia.validaPunto(
          'Aeroporto Brindisi',
          'destinazione'
        )
      )
    );

    assert.ok(
      risultati.every(
        r => r.utilizzabileSimulazione
      )
    );

    assert.equal(a.stats.aeroporti, 1);

    assert.equal(
      a.guard.diagnostica().geocoding,
      1
    );

    a.guard.interrompi();

    console.log(
      'TEST 5: CACHE AEROPORTUALE CONCORRENTE OK'
    );
  }

  // TEST 6: cache dopo abort.

  {
    const a = ambiente({

      validatore: {
        validaPunto: async () => aeroporto()
      }
    });

    await a.geografia.validaPunto(
      'Aeroporto Brindisi',
      'destinazione'
    );

    a.controller.abort(
      new Error('NCC_LEASE_PERSO')
    );

    await assert.rejects(
      a.geografia.validaPunto(
        'Aeroporto Brindisi',
        'destinazione'
      ),
      /NCC_LEASE_PERSO/
    );

    assert.equal(a.stats.aeroporti, 1);

    console.log(
      'TEST 6: CACHE DOPO ABORT PROTETTA OK'
    );
  }

  // TEST 7: interruzione aeroporto in corso.

  {
    const a = ambiente({

      validatore: {
        validaPunto: async () => aeroporto()
      },

      locate: (nome, signal, stats) =>
        new Promise((_, reject) => {

          signal.addEventListener(
            'abort',
            () => {

              stats.abortHttp++;

              reject(signal.reason);
            },
            { once: true }
          );
        })
    });

    const richiesta = a.geografia.validaPunto(
      'Aeroporto Brindisi',
      'destinazione'
    );

    const controllo = assert.rejects(
      entro(richiesta),
      /NCC_LEASE_PERSO/
    );

    await attendi(
      () => a.stats.aeroporti === 1
    );

    a.controller.abort(
      new Error('NCC_LEASE_PERSO')
    );

    await controllo;

    assert.equal(a.stats.abortHttp, 1);

    console.log(
      'TEST 7: AEROPORTO INTERROTTO OK'
    );
  }

  // TEST 8: catalogo non cooperativo.

  {
    const a = ambiente({

      catalogo: () =>
        new Promise(() => {})
    });

    const richiesta = a.geografia.validaPunto(
      'Lecce',
      'origine'
    );

    const controllo = assert.rejects(
      entro(richiesta),
      /NCC_LEASE_PERSO/
    );

    await attendi(
      () => a.stats.catalogo === 1
    );

    a.controller.abort(
      new Error('NCC_LEASE_PERSO')
    );

    await controllo;

    assert.equal(a.stats.geocoder, 0);

    assert.equal(a.stats.aeroporti, 0);

    console.log(
      'TEST 8: ATTESA CATALOGO INTERROTTA OK'
    );
  }

  // TEST 9: geocoder non cooperativo.

  {
    const a = ambiente({

      geocoder: () =>
        new Promise(() => {})
    });

    const richiesta = a.geografia.validaPunto(
      'Via Roma 10, Lecce',
      'origine'
    );

    const controllo = assert.rejects(
      entro(richiesta),
      /NCC_LEASE_PERSO/
    );

    await attendi(
      () => a.stats.geocoder === 1
    );

    a.controller.abort(
      new Error('NCC_LEASE_PERSO')
    );

    await controllo;

    assert.equal(a.stats.aeroporti, 0);

    console.log(
      'TEST 9: ATTESA GEOCODER INTERROTTA OK'
    );
  }

  // TEST 10: sessione gia chiusa.

  {
    const a = ambiente();

    a.controller.abort(
      new Error('NCC_SESSIONE_CHIUSA')
    );

    await assert.rejects(
      a.geografia.validaPunto(
        'Lecce',
        'origine'
      ),
      /NCC_SESSIONE_CHIUSA/
    );

    assert.equal(a.stats.catalogo, 0);
    assert.equal(a.stats.geocoder, 0);
    assert.equal(a.stats.aeroporti, 0);

    console.log(
      'TEST 10: SESSIONE CHIUSA PROTETTA OK'
    );
  }

  // TEST 11: terminale OSM senza consumo Google.
  {
    let terminali = 0;
    const a = ambiente({
      limits: { maxGeocoding: 1 },
      validatore: { validaPunto: async () => aeroporto() },
      cercaTerminale: async id => {
        assert.equal(id, 'turentu_w422355604');
        terminali++;
        return { lat: 40.657948, lng: 17.9392 };
      }
    });
    assert.equal(a.guard.riserva('GEOCODING'), true);
    const prima = a.guard.diagnostica().geocoding;
    const risultati = await Promise.all(Array.from({ length: 20 }, () => a.geografia.validaPunto('Aeroporto Brindisi', 'destinazione')));
    assert.ok(risultati.every(r => r.indicativo === true && r.utilizzabileSimulazione === true && r.approvabile === false && r.valido === false && r.fonteSimulazione === 'OPENSTREETMAP_TERMINAL'));
    assert.equal(terminali, 1);
    assert.equal(a.stats.aeroporti, 0);
    assert.equal(a.guard.diagnostica().geocoding, prima);
    assert.equal(a.guard.diagnostica().aeroporti, 0);
    a.guard.interrompi();
    console.log('TEST 11: TERMINALE OSM SENZA CONSUMO GOOGLE OK');
  }

  console.log(
    'TUTTI I TEST GEOGRAFIA INTEGRATION V25 OK'
  );

  console.log('CHIAMATE POSTGRESQL REALI: 0');
  console.log('CHIAMATE REDIS REALI: 0');
  console.log('CHIAMATE GOOGLE REALI: 0');

} catch (error) {

  console.error('TEST FALLITO:', error);

  process.exitCode = 1;
}
