import {
  creaValidazioneGeograficaNcc
} from '../services/ncc-validazione-geografica.service.js';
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
  { ...base, id: 'T01' },
  { ...base, id: 'T02', istatRilevato: '075035', atteso: false },
  { ...base, id: 'T03', fuoriFrazione: true, atteso: false },
  {
    ...base, id: 'T04',
    indirizzo: 'Via Antonio Vivaldi 8 (Giorgilorio), Lecce',
    atteso: false
  },
  { ...base, id: 'T05', erroreDb: true, atteso: false },
  { ...base, id: 'T06', comuneEsplicito: 'Lecce', atteso: false },
  { ...base, id: 'T07', lat: 999, atteso: false },
  { ...base, id: 'T08', osmAssente: true, atteso: false },
  { ...base, id: 'T09', cache: true },
  { ...base, id: 'T10', interrompi: true },
  {
    ...base, id: 'T11',
    indirizzo: 'Via Alessandro Volta 4 (ingresso posteriore), Castromediano, Cavallino LE',
    atteso: false
  },
  {
    ...base, id: 'T12',
    indirizzo: 'Via Alessandro Volta 4 / Via Roma 8, Castromediano, Cavallino LE',
    atteso: false
  },
  {
    ...base, id: 'T13',
    comuneEsplicito: 'Cavallino LE'
  },
  {
    ...base, id: 'T14',
    indirizzo: 'SP 10 CAVALLINO LEQUILE, N 23, Cavallino',
    atteso: false
  },
  {
    ...base, id: 'T15',
    indirizzo: 'Via Alessandro Volta, Castromediano, Cavallino LE',
    atteso: false
  },
  {
    ...base, id: 'T16',
    indirizzo: 'Via Alessandro Volta 4 (Castromediano), Cavallino LE'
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


  let chiamateOsm = 0;
  let chiamateGoogle = 0;
  let chiamateCatalogo = 0;

  const candidatoOsm = {
    valido: true,
    stato: 'VALIDATO_AUTO',
    fonte: 'OPENSTREETMAP',
    lat: c.lat,
    lon: c.lon,
    comuneAtteso: c.comune,
    originale: c.indirizzo
  };

  const validatore = creaValidazioneGeograficaNcc(
    db,
    {
      guard,

      catalogo: async () => {
        chiamateCatalogo++;
        return {
          valido: false,
          stato: 'NON_TROVATO'
        };
      },

      osm: {
        async validaPunto() {
          chiamateOsm++;

          if (c.osmAssente) return null;

          return candidatoOsm;
        }
      },

      geocoder: {
        guard,

        async validaPunto() {
          chiamateGoogle++;

          return {
            valido: false,
            stato: 'NON_TROVATO',
            fonte: 'GOOGLE_TEST_FALLBACK'
          };
        }
      }
    }
  );

  const esegui = () =>
    validatore.validaPunto(
      c.indirizzo,
      'origine',
      c.comuneEsplicito ?? null
    );

  try {
    if (c.interrompi) {
      guard.interrompi();

      await assert.rejects(esegui);

      assert.equal(queryTotali, 0);
      assert.equal(chiamateOsm, 0);
      assert.equal(chiamateGoogle, 0);
      assert.equal(chiamateCatalogo, 0);

      passati++;
      console.log('PASS', c.id, 'GUARDIA INTERROTTA');

      continue;
    }

    const r = await esegui();

    assert.equal(sconosciute.length, 0);
    assert.equal(r.valido, c.atteso);
    assert.equal(chiamateOsm, 1);
    assert.equal(chiamateCatalogo, 1);

    if (c.atteso) {
      assert.equal(r.fonte, 'OPENSTREETMAP');
      assert.equal(r.stato, 'VALIDATO_AUTO');
      assert.equal(chiamateGoogle, 0);

      assert.equal(
        r.territorioCondiviso?.valido,
        true
      );

      assert.equal(
        r.territorioCondiviso?.codiceIstatComune,
        c.istat
      );

      assert.ok(verificheComune > 0);
      assert.ok(verificheFrazione > 0);

    } else {
      assert.equal(chiamateGoogle, 1);
      assert.equal(r.fonte, 'GOOGLE_TEST_FALLBACK');
      assert.equal(r.stato, 'NON_TROVATO');
      assert.equal(r.territorioCondiviso, undefined);
    }

    if (['T07', 'T08'].includes(c.id)) {
      assert.equal(queryTotali, 0);
    }

    if (c.id === 'T02') {
      assert.ok(verificheComune > 0);
      assert.equal(verificheFrazione, 0);
    }

    if (c.id === 'T03') {
      assert.ok(verificheComune > 0);
      assert.ok(verificheFrazione > 0);
    }

    if (c.id === 'T04') {
      assert.equal(verificheComune, 0);
      assert.equal(verificheFrazione, 0);
    }

    if (['T06', 'T11', 'T12'].includes(c.id)) {
      assert.ok(verificheComune > 0);
      assert.ok(verificheFrazione > 0);
    }

    if (c.cache) {
      const primaComune = verificheComune;
      const primaFrazione = verificheFrazione;

      const secondo = await esegui();

      assert.equal(secondo.valido, true);
      assert.equal(secondo.fonte, 'OPENSTREETMAP');
      assert.equal(chiamateOsm, 2);
      assert.equal(chiamateGoogle, 0);

      assert.ok(verificheComune > primaComune);
      assert.ok(verificheFrazione > primaFrazione);

      // Simula un cambiamento della compatibilita
      // territoriale dopo il recupero dalla cache.
      c.fuoriFrazione = true;

      const terzo = await esegui();

      assert.equal(terzo.valido, false);
      assert.equal(terzo.fonte, 'GOOGLE_TEST_FALLBACK');
      assert.equal(chiamateOsm, 3);
      assert.equal(chiamateGoogle, 1);
    }

    assert.equal(sconosciute.length, 0);

    console.log(JSON.stringify({
      id: c.id,
      valido: r.valido,
      fonte: r.fonte,
      stato: r.stato,
      queryTotali,
      verificheComune,
      verificheFrazione,
      chiamateOsm,
      chiamateGoogle
    }));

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
console.log('CHIAMATE OSM REALI: 0');

if (falliti) process.exitCode = 1;
