import { creaValidazioneGeograficaNcc } from '../services/ncc-validazione-geografica.service.js';
import { statoPuntoGeograficoNcc } from '../services/ncc-geografia-stato.service.js';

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

// NCC_TEST_RIUSO_INTEGRAZIONE_V294A647B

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
  { ...base, ...{"atteso": true, "id": "B01", "validatore": true} },
  { ...base, ...{"istatRilevato": "075035", "id": "B02", "atteso": false, "validatore": true} },
  { ...base, ...{"fuoriFrazione": true, "id": "B03", "atteso": false, "validatore": true} },
  { ...base, ...{"scaduto": true, "id": "B04", "atteso": false, "validatore": true} },
  { ...base, ...{"indicativa": true, "id": "B05", "atteso": false, "validatore": true} },
  { ...base, ...{"erroreDb": true, "id": "B06", "atteso": false, "validatore": true} },
  { ...base, ...{"atteso": true, "id": "B07", "validatore": false} },
  { ...base, ...{"istatRilevato": "075035", "id": "B08", "atteso": false, "validatore": false} },
  { ...base, ...{"fuoriFrazione": true, "id": "B09", "atteso": false, "validatore": false} },
  { ...base, ...{"scaduto": true, "id": "B10", "atteso": false, "validatore": false} },
  { ...base, ...{"indicativa": true, "id": "B11", "atteso": false, "validatore": false} },
  { ...base, ...{"terminale": true, "id": "B12", "atteso": false, "validatore": false} }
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

  const adesso = Date.now();
  const scadenza = new Date(adesso + (c.scaduto ? -1000 : 3600000)).toISOString();
  const fonte = c.terminale ? 'OPENSTREETMAP_TERMINAL' : 'GOOGLE_GEOCODING';
  let chiamateOsm = 0;
  let chiamateGoogle = 0;
  const catalogo = async () => ({ stato: 'NON_TROVATO' });
  const motore = creaValidazioneGeograficaNcc(db, { guard, catalogo, osm: { validaPunto: async () => { chiamateOsm++; return null; } }, geocoder: { guard, validaPunto: async () => { chiamateGoogle++; return { valido: false, stato: 'NON_TROVATO' }; } } });
  const esegui = async () => {
    if (c.validatore) {
      const r = await motore.validaPunto(c.indirizzo, 'origine', null, { valido: true, stato: 'VALIDATO_AUTO', lat: c.lat, lon: c.lon, fonte, geoScadeIl: scadenza, posizioneIndicativa: c.indicativa === true });
      assert.equal(chiamateOsm, c.atteso ? 0 : 1);
      assert.equal(chiamateGoogle, c.atteso ? 0 : 1);
      if (c.atteso) assert.equal(r.riutilizzato, true);
      return r;
    }
    const r = await statoPuntoGeograficoNcc(db, { operatore_id: 2, origine: c.indirizzo, origine_stato_geo: 'VALIDATO_AUTO', origine_lat: c.lat, origine_lon: c.lon, origine_fonte_geo: fonte, origine_verificata_il: new Date(adesso).toISOString(), origine_geo_scade_il: scadenza, origine_dettaglio_geo: { posizioneIndicativa: c.indicativa === true } }, 'origine', { guard, adesso, risolviCatalogo: catalogo });
    assert.equal(r.statoEffettivo, c.atteso ? 'VALIDO' : c.scaduto ? 'SCADUTO' : 'DA_VERIFICARE');
    if (c.scaduto) assert.equal(queryTotali, 0);
    if (c.terminale) assert.equal(queryTotali, 0);
    return { ...r, valido: r.utilizzabile };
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

    console.log(JSON.stringify({ id: c.id, valido: r.valido, motivo: r.motivo, statoEffettivo: r.statoEffettivo, chiamateOsm, chiamateGoogle, queryTotali }));
    assert.equal(sconosciute.length, 0);
    assert.equal(r.valido, c.atteso);
    if (c.atteso) assert.ok(verificheComune > 0);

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
