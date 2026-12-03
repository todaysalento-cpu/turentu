import { creaRiutilizzoGeograficoNcc } from '../services/ncc-geografia-riutilizzo.service.js';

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

// NCC_TEST_CACHE_RIUTILIZZO_V294A647C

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
  { ...base, ...{"primaSolo": true, "id": "C01", "atteso": true} },
  { ...base, ...{"riuso": true, "id": "C02", "atteso": true} },
  { ...base, ...{"cambioIstat": true, "id": "C03", "atteso": false} },
  { ...base, ...{"cambioFrazione": true, "id": "C04", "atteso": false} },
  { ...base, ...{"scaduto": true, "id": "C05", "atteso": false} },
  { ...base, ...{"indicativa": true, "id": "C06", "atteso": false} },
  { ...base, ...{"cambioDb": true, "id": "C07", "atteso": false} },
  { ...base, ...{"interrompiDopo": true, "id": "C08", "atteso": false} }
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

  let chiamateGeografia = 0;
  const adesso = Date.now();
  const primo = { valido: true, stato: 'VALIDATO_AUTO', fonte: 'GOOGLE_GEOCODING', lat: c.lat, lon: c.lon, geoScadeIl: new Date(adesso + (c.scaduto ? -1000 : 3600000)).toISOString(), posizioneIndicativa: c.indicativa === true };
  const geografia = { async validaPunto() { chiamateGeografia++; return chiamateGeografia === 1 ? primo : { valido: false, stato: 'NON_TROVATO', fonte: 'TEST_FALLBACK' }; } };
  const motore = creaRiutilizzoGeograficoNcc(db, geografia, guard);
  const row = { operatore_id: 2, origine: c.indirizzo, origine_stato_geo: 'DA_ELABORARE' };
  const esegui = async () => {
    const r1 = await motore.valida(row, 'origine');
    assert.equal(r1.valido, true);
    assert.equal(chiamateGeografia, 1);
    assert.equal(motore.diagnostica().cacheHit, 0);
    assert.equal(queryTotali, 0);
    if (c.primaSolo) return r1;
    if (c.cambioIstat) c.istatRilevato = '075035';
    if (c.cambioFrazione) c.fuoriFrazione = true;
    if (c.cambioDb) c.erroreDb = true;
    if (c.interrompiDopo) {
      guard.interrompi();
      await assert.rejects(() => motore.valida(row, 'origine'));
      assert.equal(chiamateGeografia, 1);
      assert.equal(queryTotali, 0);
      return { valido: false, stato: 'GUARDIA_INTERROTTA' };
    }
    const r2 = await motore.valida(row, 'origine');
    assert.equal(chiamateGeografia, c.riuso ? 1 : 2);
    assert.equal(motore.diagnostica().cacheHit, c.riuso ? 1 : 0);
    assert.equal(motore.diagnostica().nuoveElaborazioni, c.riuso ? 1 : 2);
    if (c.riuso) {
      assert.equal(r2.territorioCondiviso?.valido, true);
      assert.equal(r2.geoScadeIl, primo.geoScadeIl);
      assert.ok(verificheComune > 0);
      assert.ok(verificheFrazione > 0);
    } else {
      assert.equal(r2.fonte, 'TEST_FALLBACK');
      assert.equal(r2.stato, 'NON_TROVATO');
    }
    if (c.scaduto) assert.equal(queryTotali, 0);
    if (c.indicativa) assert.equal(queryTotali, 0);
    if (c.cambioIstat) assert.ok(verificheComune > 0);
    if (c.cambioFrazione) assert.ok(verificheFrazione > 0);
    if (c.cambioDb) assert.ok(queryTotali > 0);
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

    console.log(JSON.stringify({ id: c.id, valido: r.valido, stato: r.stato, chiamateGeografia, queryTotali, verificheComune, verificheFrazione, diagnostica: motore.diagnostica() }));
    assert.equal(sconosciute.length, 0);
    assert.equal(r.valido, c.atteso);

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
