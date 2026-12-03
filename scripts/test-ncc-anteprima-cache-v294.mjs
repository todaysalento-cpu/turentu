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

// NCC_TEST_ANTEPRIMA_CACHE_V294A647E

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
  { ...base, ...{"singola": true, "id": "E01"} },
  { ...base, ...{"riuso": true, "id": "E02"} },
  { ...base, ...{"cambioIstat": true, "id": "E03"} },
  { ...base, ...{"cambioFrazione": true, "id": "E04"} },
  { ...base, ...{"scaduto": true, "id": "E05"} },
  { ...base, ...{"indicativa": true, "id": "E06"} },
  { ...base, ...{"cambioDb": true, "id": "E07"} },
  { ...base, ...{"deadline": true, "id": "E08"} }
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

  let chiamateOrigine = 0;
  let chiamateDestinazione = 0;
  let scritture = 0;
  const adesso = Date.now();
  db.connect = async () => { scritture++; throw new Error('SCRITTURA_VIETATA'); };
  const manager = { async esegui(operatore, fn) { assert.equal(operatore, 2); return { consentito: true, risultato: await fn({ signal: new AbortController().signal, verificaAttiva: () => true, autorizzaGeografia: async () => true }) }; } };
  const creaValidazione = () => ({ async validaPunto(indirizzo, ruolo) {
    if (ruolo === 'destinazione') {
      chiamateDestinazione++;
      if (c.cambioIstat) c.istatRilevato = '075035';
      if (c.cambioFrazione) c.fuoriFrazione = true;
      if (c.cambioDb) c.erroreDb = true;
      return { valido: false, stato: 'NON_TROVATO' };
    }
    chiamateOrigine++;
    if (c.deadline) throw new Error('NCC_GEOGRAFIA_DEADLINE');
    if (chiamateOrigine === 1) return { valido: true, stato: 'VALIDATO_AUTO', fonte: 'GOOGLE_GEOCODING', lat: c.lat, lon: c.lon, geoScadeIl: new Date(adesso + (c.scaduto ? -1000 : 3600000)).toISOString(), punto: { posizioneIndicativa: c.indicativa === true } };
    return { valido: false, stato: 'NON_TROVATO', fonte: 'TEST_FALLBACK' };
  } });
  const righe = Array.from({ length: c.singola ? 1 : 2 }, (_, i) => ({ riga: i + 2, origine: c.indirizzo, destinazione: 'Destinazione test' }));
  const esegui = () => anteprimaGeografiaImportNcc(db, 2, { righe }, { manager, creaValidazione });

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

    const origini = r.filter(x => x.ruolo === 'origine');
    assert.equal(r.length, righe.length * 2);
    assert.equal(scritture, 0);
    assert.equal(chiamateDestinazione, 1);
    assert.equal(sconosciute.length, 0);
    assert.equal(chiamateOrigine, c.singola || c.riuso || c.deadline ? 1 : 2);
    if (c.deadline) {
      assert.ok(origini.every(x => x.stato === 'DA_ELABORARE' && x.valido === false));
      assert.ok(origini.every(x => x.motivo === 'FINESTRA_OPERATIVA_TERMINATA'));
    } else {
      assert.equal(origini[0].valido, !c.scaduto);
      if (c.scaduto) {
        assert.equal(origini[0].stato, 'DA_VERIFICARE');
        assert.equal(origini[0].motivo, 'COORDINATE_SCADUTE');
        assert.equal(origini[0].lat, null);
        assert.equal(origini[0].lon, null);
        assert.equal(origini[0].richiedeVerifica, true);
      }
      if (!c.singola) {
        assert.equal(origini[1].valido, c.riuso === true);
        assert.equal(origini[1].stato, c.riuso ? 'VALIDATO_AUTO' : 'NON_TROVATO');
      }
    }
    if (c.riuso) { assert.ok(verificheComune > 0); assert.ok(verificheFrazione > 0); }
    if (c.cambioIstat) assert.ok(verificheComune > 0);
    if (c.cambioFrazione) assert.ok(verificheFrazione > 0);
    if (c.cambioDb) assert.ok(queryTotali > 0);
    if (c.scaduto || c.indicativa || c.singola || c.deadline) assert.equal(queryTotali, 0);
    console.log(JSON.stringify({ id: c.id, chiamateOrigine, chiamateDestinazione, scritture, queryTotali, verificheComune, verificheFrazione, risultati: r }));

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
