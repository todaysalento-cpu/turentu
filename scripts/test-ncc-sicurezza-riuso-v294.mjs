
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

// NCC_TEST_SICUREZZA_RIUSO_V294A647A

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
  { ...base, ...{"indirizzo": "Via Alessandro Volta 4, Cavallino LE", "id": "T01", "atteso": true} },
  { ...base, ...{"id": "T02", "atteso": true} },
  { ...base, ...{"istatRilevato": "075035", "id": "T03", "atteso": false} },
  { ...base, ...{"fuoriFrazione": true, "id": "T04", "atteso": false} },
  { ...base, ...{"indirizzo": "Via Antonio Vivaldi 8 (Giorgilorio), Lecce", "id": "T05", "atteso": false} },
  { ...base, ...{"erroreDb": true, "id": "T06", "atteso": false} },
  { ...base, ...{"lat": 999, "id": "T07", "atteso": false} },
  { ...base, ...{"scaduto": true, "id": "T08", "atteso": false} },
  { ...base, ...{"senzaScadenza": true, "id": "T09", "atteso": false} },
  { ...base, ...{"senzaFonte": true, "id": "T10", "atteso": false} },
  { ...base, ...{"terminale": true, "id": "T11", "atteso": false} },
  { ...base, ...{"manuale": true, "id": "T12", "atteso": false} },
  { ...base, ...{"indirizzo": "Via Alessandro Volta 4 (ingresso posteriore), Castromediano, Cavallino LE", "id": "T13", "atteso": false} },
  { ...base, ...{"indirizzo": "Via Alessandro Volta 4 / Via Roma 8, Castromediano, Cavallino LE", "id": "T14", "atteso": false} },
  { ...base, ...{"indirizzo": "Via Alessandro Volta, Castromediano, Cavallino LE", "id": "T15", "atteso": false} },
  { ...base, ...{"comuneEsplicito": "Lecce", "id": "T16", "atteso": false} },
  { ...base, ...{"indicativa": true, "id": "T17", "atteso": false} },
  { ...base, ...{"cache": true, "id": "T18", "atteso": false} },
  { ...base, ...{"cache": true, "indicativa": true, "id": "T19", "atteso": false} },
  { ...base, ...{"interrompi": true, "id": "T20", "atteso": false} },
  { ...base, ...{"id": "T21", "scadenzaDurante": true, "atteso": false} },
  { ...base, ...{"id": "T22", "cache": true, "cacheConScadenza": true, "scadenzaDurante": true, "atteso": false} },
  { ...base, ...{"id": "T23", "cache": true, "cacheConScadenza": true, "atteso": true} }
];

let passati = 0;
let falliti = 0;

for (const c of casi) {
  let queryTotali = 0;
  let verificheComune = 0;
  let verificheFrazione = 0;

  const sconosciute = [];
  let tempoSimulato = Date.now();

  const db = {
    async query(sql, params = []) {
      queryTotali++;

      if (sql.includes('AS punto_nella_localita')) {
        verificheFrazione++;
        if (c.scadenzaDurante) tempoSimulato += 7200000;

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

  const adesso = tempoSimulato;
  const orologio = () => tempoSimulato;
  const dati = {
    indirizzo: c.indirizzo,
    lat: c.lat,
    lon: c.lon,
    stato: c.manuale ? 'VALIDATO_MANUALE' : 'VALIDATO_AUTO',
    fonte: c.senzaFonte ? null : c.terminale ? 'OPENSTREETMAP_TERMINAL' : 'GOOGLE_GEOCODING',
    geoScadeIl: c.senzaScadenza ? null : new Date(adesso + (c.scaduto ? -1000 : 3600000)).toISOString(),
    comuneAtteso: c.comuneEsplicito ?? null,
    posizioneIndicativa: c.indicativa === true
  };
  const esegui = () => c.cache ? verificaRiusoCacheNcc(db, c.indirizzo, { valido: true, stato: 'VALIDATO_AUTO', fonte: dati.fonte, geoScadeIl: c.cacheConScadenza ? dati.geoScadeIl : undefined, punto: { lat: c.lat, lon: c.lon, posizioneIndicativa: c.indicativa === true } }, { guard, adesso, orologio }) : verificaRiusoAutomaticoNcc(db, dati, { guard, adesso, orologio });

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

    console.log(JSON.stringify({ id: c.id, valido: r.valido, motivo: r.motivo, queryTotali, verificheComune, verificheFrazione }));
    assert.equal(sconosciute.length, 0);
    assert.equal(r.valido, c.atteso);
    if (c.scadenzaDurante) {
      assert.equal(r.motivo, 'COORDINATE_SCADUTE');
      assert.equal(r.territorio?.valido, true);
      assert.ok(verificheComune > 0);
      assert.ok(verificheFrazione > 0);
      assert.ok(tempoSimulato >= Date.parse(dati.geoScadeIl));
    }
    if (c.id === 'T18') {
      assert.equal(r.motivo, 'SCADENZA_GEOGRAFICA_MANCANTE');
      assert.equal(queryTotali, 0);
    }
    if (c.atteso) {
      assert.equal(r.territorio?.codiceIstatComune, c.istat);
      assert.ok(verificheComune > 0);
      assert.equal(r.motivo, 'RIUSO_TERRITORIALE_CONFERMATO');
    }
    if (['T07','T08','T09','T10','T11','T12','T17','T19'].includes(c.id)) assert.equal(queryTotali, 0);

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
