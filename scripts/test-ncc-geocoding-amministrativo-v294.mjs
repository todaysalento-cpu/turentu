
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
      // NCC_MOCK_AMMINISTRAZIONE_V294A41
      if (sql.includes('FROM public.istat_comuni_2026_staging')) {
        return { rows: [{ pro_com_t: '075035', comune: 'Lecce', cod_prov: 75 }, { pro_com_t: '075020', comune: 'Cavallino', cod_prov: 75 }, { pro_com_t: '075093', comune: 'Vernole', cod_prov: 75 }] };
      }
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

    opzioni.db ?? db,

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
      null
    )
  };
}



const casi = [
  ['T01', 'Via Vittorio Pagano', 'Via V. Pagano',
    ['Via Vittorio Pagano'], true],

  ['T02', 'Via Cimabue', 'Via Giovanni Cimabue',
    ['Via Cimabue'], true],

  ['T03', 'Via Don Minzoni', 'Via Don Giovanni Minzoni',
    ['Via Don Minzoni'], true],

  ['T04', 'Via Fornari', 'Via Vito Fornari',
    ['Via Vito Fornari'], true],

  ['T05', 'Via A. M. Caprioli', 'Via Arturo Maria S.J. Caprioli',
    ['Via Arturo Maria S.J. Caprioli'], true],

  ['T06', 'Via Vivaldi', 'Via Antonio Vivaldi',
    ['Via Antonio Vivaldi', 'Via Ugolino Vivaldi'], false],

  ['T07', 'Viale Marche', 'Viale Marche',
    ['Viale Marche'], true, { civico: '11D', restituito: '11 D' }],

  ['T08', 'Via Pauliana', 'Via Pauliana',
    ['Via Pauliana'], false, { civico: '3/1', restituito: '3' }],

  ['T09', 'Via Roma', 'Via Roma',
    ['Via Roma'], false, { fuoriComune: true }],

  ['T10', 'Via Roma', 'Via Roma',
    ['Via Roma'], false, { parziale: true }],

  ['T11', 'Via Vittorio Pagano', 'Via V. Pagano',
    [], false, { catalogoAssente: true }],

  ['T12', 'Via Roma', 'Via Roma',
    [], true, { catalogoAssente: true }],

  ['T13', 'Via Giovanni Paolo II', 'Via Giovanni Paolo I',
    ['Via Giovanni Paolo II', 'Via Giovanni Paolo I'], false],

  ['T14', 'Via Giovanni Paolo II', 'Via Giovanni Paolo Secondo',
    ['Via Giovanni Paolo II', 'Via Giovanni Paolo Secondo'], false],

  ['T15', 'Via Vivaldi', 'Via Antonio Vivaldi',
    ['Via Antonio Vivaldi', 'Via Ugolino Vivaldi'], false],

  ['T16', 'Via Roma', 'Via Roma',
    ['Via Roma'], false, { precisione: 'RANGE_INTERPOLATED' }],

  ['T17', 'Via Don Giovanni Minzoni', 'Via Don Mario Minzoni',
    ['Via Don Minzoni'], false],

  ['T18', 'Via Marche', 'Viale Marche',
    ['Via Marche', 'Viale Marche'], false],
  ["T19", "Via Vittorio Pagano", "Via V. Pagano", ["Via Vittorio Pagano"], false, {"codiceOsm": "075020"}],
  ["T20", "Via Giovanni Paolo I", "Via Giovanni Paolo", ["Via Giovanni Paolo I"], false],
  ["T21", "Via V Maggio", "Via Vittorio Maggio", ["Via Vittorio Maggio"], false],
  ["T22", "Via XXIV Maggio", "Via XXV Maggio", ["Via XXIV Maggio", "Via XXV Maggio"], false],
  ["T23", "Via Antonio Vivaldi", "Via Ugolino Vivaldi", ["Via Antonio Vivaldi", "Via Ugolino Vivaldi"], false]
];

let passati = 0;
let falliti = 0;

for (const [id, richiesta, restituita, nomi, atteso, opt = {}] of casi) {
  let queryOsm = 0;
  let queryTerritorio = 0;
  const querySconosciute = [];

  const mockDb = {
    async query(sql) {
      // NCC_MOCK_AMMINISTRAZIONE_V294A41
      if (sql.includes('FROM public.istat_comuni_2026_staging')) {
        return { rows: [{ pro_com_t: '075035', comune: 'Lecce', cod_prov: 75 }, { pro_com_t: '075020', comune: 'Cavallino', cod_prov: 75 }, { pro_com_t: '075093', comune: 'Vernole', cod_prov: 75 }] };
      }
      if (sql.includes('FROM public.territorial_osm_strade_attive')) {
        queryOsm++;

        if (opt.catalogoAssente) {
          throw Object.assign(new Error('CATALOGO ASSENTE'), {
            code: '42P01'
          });
        }

        return {
          rows: nomi.map(nome => ({
            nome,
            nome_normalizzato: nome.toLowerCase(),
            codice_istat_comune: opt.codiceOsm ?? '075035',
            comune: 'Lecce'
          }))
        };
      }

      if (sql.includes('FROM public.localita_istat_alias') ||
          sql.includes('FROM public.localita_istat_2021')) {
        return { rows: [] };
      }

      if (sql.includes('FROM public.pixel_confini_comunali')) {
        queryTerritorio++;

        return {
          rows: [{
            codice_istat_comune: opt.fuoriComune ? '075020' : '075035',
            nome_comune: opt.fuoriComune ? 'Cavallino' : 'Lecce',
            anno_riferimento: 2026
          }]
        };
      }

      querySconosciute.push(sql);
      throw new Error('QUERY MOCK NON PREVISTA');
    }
  };

  const civico = opt.civico ?? '10';
  const numeroGoogle = opt.restituito ?? civico;

  const componente = (nome, tipo, breve = nome) => ({
    long_name: nome,
    short_name: breve,
    types: [tipo]
  });

  const risultatoGoogle = {
    place_id: 'TEST_' + id,
    formatted_address: restituita + ' ' + numeroGoogle + ', Lecce, Italia',
    types: ['street_address'],
    partial_match: opt.parziale ?? false,
    address_components: [
      componente(numeroGoogle, 'street_number'),
      componente(restituita, 'route'),
      componente('Lecce', 'locality'),
      componente('Lecce', 'administrative_area_level_3'),
      componente('Italia', 'country', 'IT')
    ],
    geometry: {
      location: { lat: 40.35, lng: 18.17 },
      location_type: opt.precisione ?? 'ROOFTOP'
    }
  };

  const a = ambiente({
    db: mockDb,
    fetch: tipo => tipo === 'GEOCODING'
      ? risposta({
          status: 'OK',
          results: [risultatoGoogle]
        })
      : zeroPlaces()
  });

  try {
    const r = await a.valida(richiesta + ' ' + civico + ', Lecce');

    console.log(JSON.stringify({
      id,
      richiesta,
      restituita,
      atteso,
      valido: r.valido,
      stato: r.stato,
      motivo: r.motivo,
      confronto: r.punto?.motivoConfrontoStrada,
      queryOsm,
      queryTerritorio
    }));

    assert.equal(querySconosciute.length, 0);
    assert.notEqual(r.stato, 'ERRORE_API');
    assert.ok(queryTerritorio > 0);
    assert.ok(a.stats.geocoding > 0);
    assert.equal(r.valido, atteso);

    if (atteso) {
      assert.equal(r.stato, 'VALIDATO_AUTO');
      assert.equal(r.punto?.civicoCoerente, true);
      assert.equal(r.punto?.territorio?.valido, true);
    }

    if (['T01','T02','T03','T04','T05'].includes(id)) {
      assert.equal(r.punto?.motivoConfrontoStrada, 'NOME_CONFERMATO_OSM');
      assert.equal(r.punto?.verificaOsm?.valido, true);
      assert.ok(queryOsm >= 2);
    }

    passati++;
    console.log('PASS', id);

  } catch (error) {
    falliti++;
    console.error('FAIL', id, error.message);

    if (querySconosciute.length) {
      console.error('QUERY NON PREVISTE:', querySconosciute);
    }
  } finally {
    a.guard.interrompi();
  }
}

console.log('RISULTATO:', passati + '/' + casi.length);
console.log('FALLITI:', falliti);
console.log('CHIAMATE POSTGRESQL REALI: 0');
console.log('CHIAMATE REDIS REALI: 0');
console.log('CHIAMATE GOOGLE REALI: 0');

if (falliti) process.exitCode = 1;
