
import assert from 'node:assert/strict';

import {
  verificaTerritorioCondivisoNcc
} from '../services/ncc-verifica-territoriale-condivisa.service.js';

import {
  creaGeografiaGuardNcc
} from '../services/ncc-geografia-guard.service.js';

import {
  NCC_GEO_LIMITS
} from '../services/ncc-geocoding.service.js';

// NCC_TEST_TERRITORIO_CONDIVISO_V294A621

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
  {
    ...base,
    id: 'T01'
  },
  {
    ...base,
    id: 'T02',
    fuoriFrazione: true,
    atteso: false,
    stato: 'LOCALITA_PARZIALMENTE_COMPATIBILE'
  },
  {
    ...base,
    id: 'T03',
    istatRilevato: '075035',
    atteso: false,
    stato: 'CODICE_ISTAT_NON_COMPATIBILE'
  },
  {
    ...base,
    id: 'T04',
    indirizzo:
      'Via Antonio Vivaldi 8 (Giorgilorio), Lecce',
    atteso: false,
    stato: 'COMUNI_IN_CONFLITTO',
    senzaVerificaCoordinate: true
  },
  {
    ...base,
    id: 'T05',
    lat: 999,
    atteso: false,
    stato: 'COORDINATE_NON_VALIDE',
    senzaQuery: true
  },
  {
    ...base,
    id: 'T06',
    erroreDb: true,
    atteso: false,
    stato: 'CATALOGO_TERRITORIALE_NON_DISPONIBILE'
  },
  {
    ...base,
    id: 'T07',
    stato: 'RIFERIMENTO_NON_TROVATO',
    indirizzo:
      'Via Alessandro Volta 4, ComuneInesistenteTest',
    atteso: false,
    senzaVerificaCoordinate: true
  },
  {
    ...base,
    id: 'T08',
    indirizzo:
      'Via Alessandro Volta 4, Cavallino LE',
    stato: 'COMUNE_COHERENTE',
    senzaFrazione: true
  },
  {
    ...base,
    id: 'T09',
    perimetroAssente: true,
    atteso: false,
    stato: 'COPERTURA_NON_DISPONIBILE'
  },
  {
    ...base,
    id: 'T10',
    interrompi: true
  },
  {
    ...base,
    id: 'T11',
    gidRilevato: 999999,
    atteso: false,
    stato: 'LOCALITA_NON_COMPATIBILE'
  },
  {
    ...base,
    id: 'T12',
    istatFrazioneRilevato: '075035',
    atteso: false,
    stato: 'LOCALITA_NON_COMPATIBILE'
  }
];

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

  const esegui = () =>
    verificaTerritorioCondivisoNcc(
      db,
      {
        indirizzo: c.indirizzo,
        lat: c.lat,
        lon: c.lon
      },
      { guard }
    );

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

    console.log(JSON.stringify({
      id: c.id,
      valido: r.valido,
      stato: r.stato,
      codiceIstat: r.codiceIstatComune,
      localitaGid: r.localitaGid,
      precisione: r.precisioneTerritoriale,
      queryTotali,
      verificheComune,
      verificheFrazione
    }));

    assert.equal(sconosciute.length, 0);
    assert.equal(r.valido, c.atteso);

    if (c.stato) {
      assert.equal(r.stato, c.stato);
    }

    if (c.atteso) {
      assert.equal(r.codiceIstatComune, c.istat);
      assert.equal(r.comune?.valido, true);
      assert.ok(verificheComune > 0);

      if (c.senzaFrazione) {
        assert.equal(r.localitaGid, null);
        assert.equal(verificheFrazione, 0);
        assert.equal(r.precisioneTerritoriale, 'COMUNE');
      } else {
        assert.equal(Number(r.localitaGid), 124);
        assert.equal(r.localita?.valido, true);
        assert.ok(verificheFrazione > 0);
        assert.equal(r.precisioneTerritoriale, 'LOCALITA');
      }
    }

    if (c.senzaQuery) {
      assert.equal(queryTotali, 0);
    }

    if (c.senzaVerificaCoordinate) {
      assert.equal(verificheComune, 0);
      assert.equal(verificheFrazione, 0);
      assert.notEqual(
        r.stato,
        'CATALOGO_TERRITORIALE_NON_DISPONIBILE'
      );
    }

    if (['T02', 'T11', 'T12'].includes(c.id)) {
      assert.ok(verificheComune > 0);
      assert.ok(verificheFrazione > 0);
    }

    if (['T03', 'T09'].includes(c.id)) {
      assert.ok(verificheComune > 0);
      assert.equal(verificheFrazione, 0);
    }

    if (!c.atteso) {
      assert.notEqual(r.stato, 'LOCALITA_COMPATIBILE');
      assert.notEqual(r.stato, 'COMUNE_COHERENTE');
    }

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
