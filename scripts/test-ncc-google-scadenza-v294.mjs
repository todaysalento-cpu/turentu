import { creaGeocodingNcc } from '../services/ncc-geocoding.service.js';

import assert from 'node:assert/strict';

import {
  verificaRiusoAutomaticoNcc, verificaRiusoCacheNcc
} from '../services/ncc-sicurezza-riuso.service.js';

import {
  creaGeografiaGuardNcc
} from '../services/ncc-geografia-guard.service.js';

import {
  NCC_GEO_LIMITS
} from '../services/ncc-geocoding.service.js';

// NCC_TEST_GOOGLE_CACHE_V294A647F

const comuni = [
  { pro_com_t: '075035', comune: 'Lecce', cod_prov: 75 },
  { pro_com_t: '075020', comune: 'Cavallino', cod_prov: 75 },
  { pro_com_t: '075093', comune: 'Vernole', cod_prov: 75 },
  { pro_com_t: '075083', comune: 'Surbo', cod_prov: 75 }
];

const localita = [
  {
    gid: 124,
    loc_id: 'TEST_CASTROMEDIANO',
    nome: 'Castromediano',
    tipo_loc: 1,
    codice_istat_comune: '075020',
    comune_ufficiale: 'Cavallino'
  },
  {
    gid: 999001,
    loc_id: 'TEST_GIORGILORIO',
    nome: 'Giorgilorio',
    tipo_loc: 1,
    codice_istat_comune: '075083',
    comune_ufficiale: 'Surbo'
  }
];

const base = {
  indirizzo:
    'Via Alessandro Volta 4, Castromediano, Cavallino LE',
  lat: 40.35,
  lon: 18.17,
  comune: 'Cavallino',
  istat: '075020',
  atteso: true,
  stato: 'LOCALITA_COMPATIBILE'
};

const casi = [{ ...base, id: 'G01-G07' }];
globalThis.fetch = async () => { throw new Error('HTTP_REALE_VIETATO'); };

let passati = 0;
let falliti = 0;

for (const c of casi) {
  let queryTotali = 0;
  let verificheComune = 0;
  let verificheFrazione = 0;

  const sconosciute = [];

  const db = {
    async query(sql, params = []) {
      queryTotali++;

      if (sql.includes('AS punto_nella_localita')) {
        verificheFrazione++;

        const gid = Number(params[0]);
        const l = localita.find(x => x.gid === gid);

        return {
          rows: l ? [{
            ...l,
            gid: c.gidRilevato ?? l.gid,
            codice_istat_comune:
              c.istatFrazioneRilevato ??
              l.codice_istat_comune,
            localita_valida: true,
            comune_valido: true,
            punto_nella_localita: !c.fuoriFrazione,
            punto_nel_comune: true,
            area_fuori_m2: 0
          }] : []
        };
      }

      if (
        sql.includes('FROM public.localita_istat_alias')
      ) {
        return { rows: [] };
      }

      if (
        sql.includes('FROM public.localita_istat_2021')
      ) {
        return { rows: localita };
      }

      if (
        sql.includes('FROM public.istat_comuni_2026_staging')
      ) {
        if (c.erroreDb) {
          throw new Error('CATALOGO_TEST_INDISPONIBILE');
        }

        if (sql.includes('WHERE pro_com_t = $1')) {
          return {
            rows: comuni
              .filter(x => x.pro_com_t === params[0])
              .map(x => ({
                codice_istat: x.pro_com_t,
                nome: x.comune
              }))
          };
        }

        return { rows: comuni };
      }

      if (
        sql.includes('FROM public.pixel_confini_comunali')
      ) {
        verificheComune++;

        if (c.perimetroAssente) {
          return { rows: [] };
        }

        return {
          rows: [{
            codice_istat_comune:
              c.istatRilevato ?? c.istat,
            nome_comune: c.comune,
            anno_riferimento: 2026
          }]
        };
      }

      sconosciute.push(sql);

      throw new Error('QUERY MOCK NON PREVISTA');
    }
  };

  const guard = creaGeografiaGuardNcc({
    signal: new AbortController().signal,
    limits: {
      ...NCC_GEO_LIMITS,
      timeoutMs: 1000,
      deadlineMs: 10000
    }
  });

  const orologioOriginale = Date.now;
  const t = orologioOriginale();
  let ora = t;
  let providerIndisponibile = false;
  Date.now = () => ora;
  let chiamateGeo = 0;
  let chiamatePlaces = 0;
  const queryOriginale = db.query.bind(db);
  db.query = async (sql, params = []) => {
    if (sql.includes('territorial_osm_strade_attive')) return { rows: [] };
    return queryOriginale(sql, params);
  };
  const indirizzo = c.indicativa ? 'Via Alessandro Volta, Cavallino LE' : c.indirizzo;
  const comune = c.esplicito ? 'Lecce' : null;
  const candidato = { place_id: 'TEST_GOOGLE_1', formatted_address: indirizzo, types: [c.indicativa ? 'route' : 'street_address'], geometry: { location: { lat: c.lat, lng: c.lon }, location_type: c.indicativa ? 'GEOMETRIC_CENTER' : 'ROOFTOP' }, address_components: [{ long_name: 'Via Alessandro Volta', types: ['route'] }, { long_name: 'Italia', types: ['country'] }, ...(!c.indicativa ? [{ long_name: '4', types: ['street_number'] }] : [])] };
  const motore = creaGeocodingNcc(db, { guard, apiKey: 'TEST_ONLY', limits: { ...NCC_GEO_LIMITS, timeoutMs: 1000 }, fetchImpl: async url => {
    const u = new URL(url);
    let data;
    if (u.hostname === 'maps.googleapis.com') {
      chiamateGeo++;
      if (providerIndisponibile) throw new Error('PROVIDER_TEST_INDISPONIBILE');
      data = { status: 'OK', results: [candidato] };
    } else if (u.hostname === 'places.googleapis.com') {
      chiamatePlaces++;
      data = { places: [] };
    } else { throw new Error('PROVIDER NON PREVISTO'); }
    return { ok: true, status: 200, json: async () => data };
  } });
  const valida = () => motore.validaPunto(indirizzo, comune);

  try {
    // NCC_TEST_TEMPORALE_GOOGLE_V294A648B95
    const r1 = await valida();
    assert.equal(r1.valido, true);
    assert.equal(r1.geoScadeIl, new Date(t+86400000).toISOString());
    assert.equal(chiamateGeo, 1);
    console.log('PASS G01 - VALIDITA INIZIALE 24 ORE');
    passati++;
    ora = t+21600000;
    const r2 = await valida();
    assert.equal(r2.valido, true);
    assert.equal(r2.geoScadeIl, r1.geoScadeIl);
    assert.equal(chiamateGeo, 1);
    console.log('PASS G02 - CACHE DOPO 6 ORE');
    passati++;
    ora = t+82800000;
    const r3 = await valida();
    assert.equal(r3.valido, true);
    assert.equal(r3.geoScadeIl, r1.geoScadeIl);
    assert.equal(chiamateGeo, 1);
    console.log('PASS G03 - CACHE DOPO 23 ORE');
    passati++;
    ora = t+86400000;
    const r4 = await valida();
    assert.equal(chiamateGeo, 2);
    console.log('PASS G04 - INVALIDAZIONE AL LIMITE ESATTO');
    passati++;
    assert.equal(r4.valido, true);
    assert.equal(r4.geoScadeIl, new Date(ora+86400000).toISOString());
    console.log('PASS G05 - NUOVA SCADENZA');
    passati++;
    ora += 3600000;
    const r5 = await valida();
    assert.equal(r5.valido, true);
    assert.equal(r5.geoScadeIl, r4.geoScadeIl);
    assert.equal(chiamateGeo, 2);
    console.log('PASS G06 - NUOVA SCADENZA CONSERVATA');
    passati++;
    ora = Date.parse(r4.geoScadeIl);
    providerIndisponibile = true;
    const r6 = await valida();
    assert.equal(r6.valido, false);
    assert.ok(chiamateGeo >= 3);
    assert.equal(sconosciute.length, 0);
    console.log('PASS G07 - PROVIDER INDISPONIBILE NESSUN RIUSO SCADUTO');
    passati++;

  } catch (error) {
    falliti++;
    console.error('FAIL', c.id, error.message);

    if (sconosciute.length) {
      console.error('QUERY NON PREVISTE:', sconosciute);
    }
  } finally {
    Date.now = orologioOriginale;
    guard.interrompi();
  }
}

console.log('RISULTATO:', passati + '/7');
console.log('FALLITI:', falliti);
console.log('CHIAMATE POSTGRESQL REALI: 0');
console.log('CHIAMATE REDIS REALI: 0');
console.log('CHIAMATE GOOGLE REALI: 0');

if (falliti) process.exitCode = 1;
