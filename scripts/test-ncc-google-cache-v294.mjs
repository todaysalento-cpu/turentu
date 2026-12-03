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

const casi = [
  { ...base, ...{"singola": true, "id": "F01"} },
  { ...base, ...{"riuso": true, "id": "F02"} },
  { ...base, ...{"cambioIstat": true, "id": "F03"} },
  { ...base, ...{"cambioFrazione": true, "id": "F04"} },
  { ...base, ...{"indicativa": true, "id": "F05"} },
  { ...base, ...{"cambioDb": true, "id": "F06"} },
  { ...base, ...{"esplicito": true, "id": "F07"} },
  { ...base, ...{"concorrenti": true, "id": "F08"} },
  { ...base, ...{"invalidazione": true, "id": "F09"} },
  { ...base, ...{"interrompiDopo": true, "id": "F10"} }
];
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
      data = { status: 'OK', results: [candidato] };
    } else if (u.hostname === 'places.googleapis.com') {
      chiamatePlaces++;
      data = { places: [] };
    } else { throw new Error('PROVIDER NON PREVISTO'); }
    return { ok: true, status: 200, json: async () => data };
  } });
  const valida = () => motore.validaPunto(indirizzo, comune);
  const esegui = async () => {
    if (c.esplicito) {
      const r = await valida();
      assert.equal(r.valido, false);
      assert.equal(r.motivo, 'COMUNE_ESPLICITO_IN_CONFLITTO');
      assert.equal(chiamateGeo, 0);
      return r;
    }
    if (c.concorrenti) {
      const risultati = await Promise.all(Array.from({ length: 10 }, valida));
      assert.ok(risultati.every(x => x.valido === true));
      assert.equal(chiamateGeo, 1);
      assert.equal(motore.diagnostica().cache, 1);
      return risultati[0];
    }
    const r1 = await valida();
    assert.equal(r1.valido, true);
    assert.equal(r1.stato, 'VALIDATO_AUTO');
    assert.equal(chiamateGeo, 1);
    if (c.indicativa) assert.equal(r1.punto.posizioneIndicativa, true);
    if (c.singola) return r1;
    if (c.interrompiDopo) {
      guard.interrompi();
      await assert.rejects(valida);
      assert.equal(chiamateGeo, 1);
      return { valido: false, stato: 'GUARDIA_INTERROTTA' };
    }
    if (c.cambioIstat) c.istatRilevato = '075035';
    if (c.cambioFrazione || c.invalidazione) c.fuoriFrazione = true;
    if (c.cambioDb) c.erroreDb = true;
    const prima = queryTotali;
    if (c.invalidazione) {
      const risultati = await Promise.all(Array.from({ length: 10 }, valida));
      assert.ok(risultati.every(x => x.valido === false));
      assert.equal(chiamateGeo, 2);
      assert.equal(motore.diagnostica().cache, 1);
      return risultati[0];
    }
    const r2 = await valida();
    if (c.riuso) {
      assert.equal(r2.valido, true);
      assert.equal(chiamateGeo, 1);
      assert.ok(queryTotali > prima);
    } else if (c.indicativa) {
      assert.equal(chiamateGeo, 2);
      assert.equal(r2.punto?.posizioneIndicativa, true);
    } else {
      assert.equal(r2.valido, false);
      assert.equal(chiamateGeo, c.cambioDb ? 1 : 2);
    }
    return r2;
  };

  try {
    if (c.interrompi) {
      guard.interrompi();

      await assert.rejects(esegui);
      assert.equal(queryTotali, 0);

      passati++;
      console.log('PASS', c.id, 'GUARDIA INTERROTTA');

      continue;
    }

    const r = await esegui();

    assert.equal(sconosciute.length, 0);
    assert.equal(r.valido, Boolean(c.singola || c.riuso || c.concorrenti || c.indicativa));
    console.log(JSON.stringify({ id: c.id, valido: r.valido, stato: r.stato, motivo: r.motivo, chiamateGeo, chiamatePlaces, queryTotali, verificheComune, verificheFrazione, cache: motore.diagnostica().cache }));

    passati++;
    console.log('PASS', c.id);

  } catch (error) {
    falliti++;
    console.error('FAIL', c.id, error.message);

    if (sconosciute.length) {
      console.error('QUERY NON PREVISTE:', sconosciute);
    }
  } finally {
    guard.interrompi();
  }
}

console.log('RISULTATO:', passati + '/' + casi.length);
console.log('FALLITI:', falliti);
console.log('CHIAMATE POSTGRESQL REALI: 0');
console.log('CHIAMATE REDIS REALI: 0');
console.log('CHIAMATE GOOGLE REALI: 0');

if (falliti) process.exitCode = 1;
