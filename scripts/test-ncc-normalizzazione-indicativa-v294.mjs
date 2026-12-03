import { anteprimaGeografiaImportNcc } from '../services/ncc-geografia-prenotazioni.service.js';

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

// NCC_TEST_NORMALIZZAZIONE_INDICATIVA_V294A648A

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
  { ...base, ...{"superiore": true, "atteso": true, "id": "A01"} },
  { ...base, ...{"interno": true, "atteso": true, "id": "A02"} },
  { ...base, ...{"superiore": false, "interno": true, "atteso": true, "id": "A03"} },
  { ...base, ...{"superiore": true, "interno": false, "atteso": true, "id": "A04"} },
  { ...base, ...{"superiore": false, "interno": false, "atteso": false, "id": "A05"} },
  { ...base, ...{"atteso": false, "id": "A06"} },
  { ...base, ...{"precisioneSuperiore": "ROOFTOP", "precisioneAttesa": "ROOFTOP", "atteso": false, "id": "A07"} },
  { ...base, ...{"precisioneInterna": "STRADA", "precisioneAttesa": "STRADA", "atteso": false, "id": "A08"} }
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

  let chiamate = 0;
  let scritture = 0;
  db.connect = async () => { scritture++; throw new Error('SCRITTURA_VIETATA'); };
  const manager = { async esegui(operatore, fn) { assert.equal(operatore, 2); return { consentito: true, risultato: await fn({ signal: new AbortController().signal, verificaAttiva: () => true, autorizzaGeografia: async () => true }) }; } };
  const creaValidazione = () => ({ async validaPunto(indirizzo, ruolo) {
    chiamate++;
    if (ruolo === 'destinazione') return { valido: false, stato: 'NON_TROVATO' };
    return { valido: true, stato: 'VALIDATO_AUTO', fonte: 'GOOGLE_GEOCODING', lat: c.lat, lon: c.lon, posizioneIndicativa: c.superiore, precisione: c.precisioneSuperiore, punto: { posizioneIndicativa: c.interno, precisione: c.precisioneInterna } };
  } });
  const esegui = () => anteprimaGeografiaImportNcc(db, 2, { righe: [{ riga: 2, origine: c.indirizzo, destinazione: 'Destinazione test' }] }, { manager, creaValidazione });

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

    assert.equal(r.length, 2);
    const origine = r.find(x => x.ruolo === 'origine');
    assert.equal(origine.valido, true);
    assert.equal(origine.stato, 'VALIDATO_AUTO');
    assert.equal(origine.posizioneIndicativa, c.atteso);
    assert.equal(origine.precisione, c.precisioneAttesa ?? null);
    assert.equal(origine.lat, c.lat);
    assert.equal(origine.lon, c.lon);
    assert.equal(chiamate, 2);
    assert.equal(scritture, 0);
    assert.equal(queryTotali, 0);
    assert.equal(sconosciute.length, 0);
    console.log(JSON.stringify({ id: c.id, posizioneIndicativa: origine.posizioneIndicativa, precisione: origine.precisione, stato: origine.stato, scritture, queryTotali }));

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
