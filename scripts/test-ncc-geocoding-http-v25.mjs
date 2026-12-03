
import assert from 'node:assert/strict';

import {
  creaGeocodingNcc,
  NCC_GEO_LIMITS
} from '../services/ncc-geocoding.service.js';

import {
  creaGeografiaGuardNcc
} from '../services/ncc-geografia-guard.service.js';

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

const db = {
  async query(sql) {
    if (sql.includes('FROM public.territorial_osm_strade_attive')) {
      return { rows: [] };
    }


    if (
      sql.includes('FROM public.localita_istat_alias')
    ) {
      return { rows: [] };
    }

    if (
      sql.includes('FROM public.localita_istat_2021')
    ) {
      return { rows: [] };
    }

    if (
      sql.includes('FROM public.pixel_confini_comunali')
    ) {
      return {
        rows: [{
          codice_istat_comune: '075035',
          nome_comune: 'Lecce',
          anno_riferimento: 2026
        }]
      };
    }

    throw new Error('QUERY MOCK NON PREVISTA');
  }
};

function risposta(data) {

  return {
    ok: true,
    status: 200,

    async json() {
      return data;
    }
  };
}

function zeroGeocoding() {

  return risposta({
    status: 'ZERO_RESULTS',
    results: []
  });
}

function zeroPlaces() {

  return risposta({
    places: []
  });
}

function blocca(signal, callback) {

  return new Promise((_, reject) => {

    function annulla() {

      callback();

      reject(
        signal.reason ??
        new Error('ABORT')
      );
    }

    if (signal.aborted) {

      annulla();

      return;
    }

    signal.addEventListener(
      'abort',
      annulla,
      { once: true }
    );
  });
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
            new Error('TIMEOUT TEST ESTERNO')
          ),
          ms
        );
      })
    ]);

  } finally {

    clearTimeout(timer);
  }
}

function ambiente(opzioni = {}) {

  const controller = new AbortController();

  const stats = {

    geocoding: 0,

    places: 0,

    abortHttp: 0,

    json: 0
  };

  const limits = {

    ...NCC_GEO_LIMITS,

    maxGeocoding: 100,

    maxPlaces: 20,

    timeoutMs: 1000,

    deadlineMs: 10000,

    ...opzioni.limits
  };

  const guard = creaGeografiaGuardNcc({

    signal: controller.signal,

    limits
  });

  const geocoder = creaGeocodingNcc(

    db,

    {
      guard,

      limits,

      apiKey: 'TEST_ONLY',

      fetchImpl: async (url, options) => {

        const u = new URL(url);

        let tipo;

        if (
          u.hostname === 'maps.googleapis.com' &&
          u.pathname === '/maps/api/geocode/json'
        ) {

          tipo = 'GEOCODING';

          stats.geocoding++;

        } else if (
          u.hostname === 'places.googleapis.com' &&
          u.pathname === '/v1/places:searchText'
        ) {

          tipo = 'PLACES';

          stats.places++;

        } else {

          throw new Error(
            'PROVIDER MOCK NON PREVISTO'
          );
        }

        if (opzioni.fetch) {

          return opzioni.fetch(
            tipo,
            options.signal,
            stats
          );
        }

        return tipo === 'GEOCODING'
          ? zeroGeocoding()
          : zeroPlaces();
      }
    }
  );

  return {

    controller,

    guard,

    geocoder,

    stats,

    valida: (
      indirizzo = 'Via Roma 10, Lecce'
    ) => geocoder.validaPunto(
      indirizzo,
      'Lecce'
    )
  };
}

try {

  // TEST 1: chiamate HTTP ordinarie.

  {
    const a = ambiente();

    const r = await a.valida();

    assert.equal(r.valido, false);

    assert.equal(r.stato, 'NON_TROVATO');

    assert.ok(a.stats.geocoding >= 1);

    assert.equal(a.stats.places, 1);

    assert.equal(
      a.guard.diagnostica().geocoding,
      a.stats.geocoding
    );

    assert.equal(
      a.guard.diagnostica().places,
      a.stats.places
    );

    a.guard.interrompi();

    console.log(
      'TEST 1: CONTABILIZZAZIONE HTTP OK'
    );
  }

  // TEST 2: cache concorrente.

  {
    const a = ambiente();

    const risultati = await Promise.all(
      Array.from(
        { length: 20 },
        () => a.valida()
      )
    );

    assert.ok(
      risultati.every(
        r => r.stato === 'NON_TROVATO'
      )
    );

    const prima = { ...a.stats };

    await a.valida();

    assert.deepEqual(a.stats, prima);

    assert.equal(a.stats.places, 1);

    assert.equal(
      a.geocoder.diagnostica().cache,
      1
    );

    a.guard.interrompi();

    console.log(
      'TEST 2: CACHE CONCORRENTE OK'
    );
  }

  // TEST 3: budget concorrente.

  {
    const a = ambiente({

      limits: {

        maxGeocoding: 5,

        maxPlaces: 2
      }
    });

    await Promise.all(
      Array.from(
        { length: 20 },
        (_, i) => a.valida(
          'Via Roma ' + (i + 1) + ', Lecce'
        )
      )
    );

    assert.equal(a.stats.geocoding, 5);

    assert.equal(a.stats.places, 2);

    assert.equal(
      a.guard.diagnostica().geocoding,
      5
    );

    assert.equal(
      a.guard.diagnostica().places,
      2
    );

    a.guard.interrompi();

    console.log(
      'TEST 3: BUDGET HTTP CONCORRENTE OK'
    );
  }

  // TEST 4: abort durante Geocoding.

  {
    const a = ambiente({

      fetch: (tipo, signal, stats) =>
        blocca(signal, () => {
          stats.abortHttp++;
        })
    });

    const richiesta = a.valida();

    const controllo = assert.rejects(
      entro(richiesta),
      /NCC_LEASE_PERSO/
    );

    await attendi(
      () => a.stats.geocoding === 1
    );

    a.controller.abort(
      new Error('NCC_LEASE_PERSO')
    );

    await controllo;

    assert.equal(a.stats.abortHttp, 1);

    assert.equal(a.stats.places, 0);

    console.log(
      'TEST 4: GEOCODING HTTP INTERROTTO OK'
    );
  }

  // TEST 5: abort durante Places.

  {
    const a = ambiente({

      fetch: (tipo, signal, stats) => {

        if (tipo === 'GEOCODING') {

          return zeroGeocoding();
        }

        return blocca(signal, () => {
          stats.abortHttp++;
        });
      }
    });

    const richiesta = a.valida();

    const controllo = assert.rejects(
      entro(richiesta),
      /NCC_LEASE_PERSO/
    );

    await attendi(
      () => a.stats.places === 1
    );

    const prima = a.stats.geocoding;

    a.controller.abort(
      new Error('NCC_LEASE_PERSO')
    );

    await controllo;

    assert.equal(a.stats.abortHttp, 1);

    assert.equal(a.stats.geocoding, prima);

    console.log(
      'TEST 5: PLACES HTTP INTERROTTO OK'
    );
  }

  // TEST 6: abort durante lettura JSON.

  {
    const a = ambiente({

      fetch: (tipo, signal, stats) => ({

        ok: true,

        async json() {

          stats.json++;

          return blocca(signal, () => {
            stats.abortHttp++;
          });
        }
      })
    });

    const richiesta = a.valida();

    const controllo = assert.rejects(
      entro(richiesta),
      /NCC_LEASE_PERSO/
    );

    await attendi(
      () => a.stats.json === 1
    );

    a.controller.abort(
      new Error('NCC_LEASE_PERSO')
    );

    await controllo;

    assert.equal(a.stats.abortHttp, 1);

    assert.equal(a.stats.places, 0);

    console.log(
      'TEST 6: LETTURA JSON INTERROTTA OK'
    );
  }

  // TEST 7: timeout provider cooperativo.

  {
    const a = ambiente({

      limits: {

        timeoutMs: 50
      },

      fetch: (tipo, signal, stats) =>
        blocca(signal, () => {
          stats.abortHttp++;
        })
    });

    const r = await entro(a.valida());

    assert.equal(r.stato, 'ERRORE_API');

    assert.equal(a.stats.abortHttp, 1);

    assert.equal(a.stats.places, 0);

    assert.equal(a.guard.signal.aborted, false);

    a.guard.interrompi();

    console.log(
      'TEST 7: TIMEOUT HTTP COOPERATIVO OK'
    );
  }

  // TEST 8: cache dopo interruzione.

  {
    const a = ambiente();

    await a.valida();

    const prima = { ...a.stats };

    a.controller.abort(
      new Error('NCC_LEASE_PERSO')
    );

    await assert.rejects(
      a.valida(),
      /NCC_LEASE_PERSO/
    );

    assert.deepEqual(a.stats, prima);

    console.log(
      'TEST 8: CACHE DOPO ABORT OK'
    );
  }

  // TEST 9: budget condiviso esaurito.

  {
    const a = ambiente({

      limits: {

        maxGeocoding: 1
      }
    });

    assert.equal(
      a.guard.riserva('AEROPORTO'),
      true
    );

    const r = await a.valida();

    assert.equal(r.stato, 'DA_ELABORARE');

    assert.equal(r.motivo, 'BUDGET_GEOCODING_SESSIONE_LOCALE');

    assert.equal(a.stats.geocoding, 0);

    assert.equal(a.stats.places, 0);

    a.guard.interrompi();

    console.log(
      'TEST 9: BUDGET AEROPORTI CONDIVISO OK'
    );
  }

  // TEST 10: provider non cooperativo.
  // Verifica se il timeout HTTP e' realmente
  // rispettato anche quando fetch ignora il signal.

  {
    const a = ambiente({

      limits: {

        timeoutMs: 50,

        deadlineMs: 1000
      },

      fetch: () =>
        new Promise(() => {})
    });

    const inizio = performance.now();

    let risultato;

    try {

      risultato = await entro(
        a.valida(),
        1500
      );

    } catch (error) {

      risultato = {
        stato: 'INTERROTTO',
        motivo: error.message
      };
    }

    const durata = Math.round(
      performance.now() - inizio
    );

    console.log(
      'TEST 10: DURATA PROVIDER NON COOPERATIVO:',
      durata,
      'ms'
    );

    console.log(
      'TEST 10: ESITO:',
      risultato.stato
    );

    a.guard.interrompi();

    assert.ok(
      durata < 500,
      'TIMEOUT HTTP NON RISPETTATO'
    );

    assert.equal(
      risultato.stato,
      'ERRORE_API'
    );

    console.log(
      'TEST 10: TIMEOUT NON COOPERATIVO OK'
    );
  }

  console.log(
    'TUTTI I TEST GEOCODING HTTP V25 OK'
  );

} catch (error) {

  console.error('TEST FALLITO:', error);

  process.exitCode = 1;

} finally {

  console.log('CHIAMATE POSTGRESQL REALI: 0');

  console.log('CHIAMATE REDIS REALI: 0');

  console.log('CHIAMATE GOOGLE REALI: 0');
}
