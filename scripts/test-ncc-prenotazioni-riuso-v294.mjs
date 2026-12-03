import { validaGeografiaPrenotazioniNcc } from '../services/ncc-geografia-prenotazioni.service.js';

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

// NCC_TEST_PRENOTAZIONI_RIUSO_V294A647D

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
  { ...base, ...{"persistita": true, "id": "D01"} },
  { ...base, ...{"persistita": true, "istatRilevato": "075035", "id": "D02"} },
  { ...base, ...{"persistita": true, "fuoriFrazione": true, "id": "D03"} },
  { ...base, ...{"persistita": true, "scaduto": true, "id": "D04"} },
  { ...base, ...{"persistita": true, "indicativa": true, "id": "D05"} },
  { ...base, ...{"cache": true, "id": "D06"} },
  { ...base, ...{"cache": true, "cambioTerritorio": true, "id": "D07"} },
  { ...base, ...{"manuale": true, "id": "D08"} },
  { ...base, ...{"terminale": true, "id": "D09"} },
  { ...base, ...{"approvata": true, "id": "D10"} },
  { ...base, ...{"id": "S04", "scadenzaMotoreScaduta": true} },
  { ...base, ...{"id": "S05", "scadenzaMotoreInvalida": true} },
  { ...base, ...{"id": "S07", "scadenzaMotoreAssente": true} }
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
  const verificata = new Date(adesso).toISOString();
  const aggiornamenti = [];
  const transazioni = [];
  let chiamateMotore = 0;
  let rilasci = 0;
  const creaRow = id => ({ id, operatore_id: 2, origine: c.terminale ? 'Brindisi' : c.indirizzo, destinazione: 'Destinazione test', origine_stato_geo: c.manuale ? 'VALIDATO_MANUALE' : c.persistita ? 'VALIDATO_AUTO' : 'DA_ELABORARE', origine_lat: c.lat, origine_lon: c.lon, origine_fonte_geo: 'GOOGLE_GEOCODING', origine_verificata_il: verificata, origine_geo_scade_il: scadenza, origine_dettaglio_geo: { posizioneIndicativa: c.indicativa === true }, destinazione_stato_geo: 'VALIDATO_MANUALE', destinazione_lat: 40.35, destinazione_lon: 18.17, destinazione_verificata_il: verificata, destinazione_geo_scade_il: new Date(adesso + 3600000).toISOString(), origine_candidati_riuso: [], destinazione_candidati_riuso: [], revisione_geo: verificata, origine_revisione_geo: verificata, gruppo_approvato: c.approvata === true, volo_aeroporto: c.terminale ? 'BDS' : null, volo_direzione: c.terminale ? 'arrivo' : null });
  const rows = c.cache ? [creaRow('1'), creaRow('2')] : [creaRow('1')];
  const queryTerritorio = db.query.bind(db);
  db.query = async (sql, params = []) => {
    if (sql.includes('AS origine_candidati_riuso') && sql.includes('AS gruppo_approvato')) { assert.equal(params[0], 2); return { rows }; }
    return queryTerritorio(sql, params);
  };
  db.connect = async () => ({ async query(sql, params = []) {
    const comando = sql.trim();
    if (['BEGIN','COMMIT','ROLLBACK'].includes(comando)) { transazioni.push(comando); return { rows: [] }; }
    if (comando.startsWith('SET LOCAL') || comando.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] };
    if (comando.startsWith('UPDATE public.ncc_prenotazioni_esterne')) { assert.equal(params[0], 2); aggiornamenti.push(params); if (c.cambioTerritorio && aggiornamenti.length === 1) c.fuoriFrazione = true; return { rowCount: 1 }; }
    throw new Error('QUERY CLIENT NON PREVISTA: '+sql);
  }, release() { rilasci++; } });
  const manager = { async esegui(operatore, fn) { assert.equal(operatore, 2); return { consentito: true, risultato: await fn({ signal: new AbortController().signal, verificaAttiva: () => true, autorizzaGeografia: async () => true }) }; } };
  const creaValidazione = () => ({ async validaPunto(indirizzo, ruolo) {
    chiamateMotore++;
    if (c.scadenzaMotoreAssente) return { valido: true, stato: 'VALIDATO_AUTO', fonte: 'GOOGLE_GEOCODING', lat: c.lat, lon: c.lon, riutilizzato: true };
    if (c.scadenzaMotoreScaduta || c.scadenzaMotoreInvalida) return { valido: true, stato: 'VALIDATO_AUTO', fonte: 'GOOGLE_GEOCODING', lat: c.lat, lon: c.lon, geoScadeIl: c.scadenzaMotoreInvalida ? 'INVALIDA' : new Date(adesso-1000).toISOString() };
    assert.equal(ruolo, 'origine');
    if (c.terminale) { assert.equal(indirizzo, 'Aeroporto di Brindisi (BDS), Brindisi'); return { valido: true, stato: 'VALIDATO_AUTO', fonte: 'OPENSTREETMAP_TERMINAL', lat: 40.657948, lon: 17.9392 }; }
    if (c.cache && chiamateMotore === 1) return { valido: true, stato: 'VALIDATO_AUTO', fonte: 'GOOGLE_GEOCODING', lat: c.lat, lon: c.lon, geoScadeIl: scadenza };
    return { valido: false, stato: 'NON_TROVATO', fonte: 'TEST_FALLBACK' };
  }, diagnostica: () => ({ chiamateMotore }) });
  const esegui = () => validaGeografiaPrenotazioniNcc(db, 2, { ids: rows.map(x => x.id) }, { manager, creaValidazione });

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

    const attese = { D01: [0,0], D02: [1,1], D03: [1,1], D04: [1,1], D05: [1,1], D06: [1,2], D07: [2,2], D08: [0,0], D09: [1,1], D10: [0,0], S04: [1,1], S05: [1,1], S07: [1,1] }[c.id];
    assert.equal(chiamateMotore, attese[0]);
    assert.equal(aggiornamenti.length, attese[1]);
    assert.equal(rilasci, attese[1]);
    assert.equal(r.puntiSalvati, attese[1]);
    assert.equal(r.parziale, false);
    assert.equal(r.puntiEsaminati, rows.length * 2);
    assert.equal(sconosciute.length, 0);
    assert.deepEqual(transazioni, Array.from({ length: attese[1] }, () => ['BEGIN','COMMIT']).flat());
    const origini = r.risultati.filter(x => x.ruolo === 'origine');
    if (c.id === 'D01') { assert.equal(origini[0].riutilizzato, true); assert.ok(verificheComune > 0); }
    if (['D02','D03','D04','D05'].includes(c.id)) { assert.equal(origini[0].stato, 'NON_TROVATO'); assert.equal(aggiornamenti[0][4], null); }
    if (c.id === 'D06') { assert.ok(origini.every(x => x.stato === 'VALIDATO_AUTO')); assert.ok(verificheFrazione > 0); }
    if (c.id === 'D06') {
      assert.equal(aggiornamenti[0][10], scadenza);
      assert.equal(aggiornamenti[1][10], scadenza);
      assert.equal(aggiornamenti[0][10], aggiornamenti[1][10]);
      assert.ok(aggiornamenti.every(x => x[12] === true));
      console.log('PASS S01-S03 - SCADENZA SQL ORIGINALE CONSERVATA');
    }
    if (c.id === 'D07') { assert.equal(origini[0].stato, 'VALIDATO_AUTO'); assert.equal(origini[1].stato, 'NON_TROVATO'); assert.ok(verificheFrazione > 0); }
    if (c.scadenzaMotoreScaduta || c.scadenzaMotoreInvalida) {
      assert.equal(origini[0].stato, 'DA_VERIFICARE');
      assert.equal(origini[0].motivo, 'COORDINATE_SCADUTE');
      assert.equal(aggiornamenti[0][4], null);
      assert.equal(aggiornamenti[0][5], null);
      assert.equal(aggiornamenti[0][10], null);
      assert.equal(aggiornamenti[0][12], false);
    }
    if (c.scadenzaMotoreAssente) {
      assert.equal(origini[0].stato, 'DA_VERIFICARE');
      assert.equal(origini[0].motivo, 'SCADENZA_GEOGRAFICA_MANCANTE');
      assert.equal(aggiornamenti[0][4], null);
      assert.equal(aggiornamenti[0][5], null);
      assert.equal(aggiornamenti[0][10], null);
      assert.equal(aggiornamenti[0][12], false);
    }
    if (c.manuale) { assert.equal(origini[0].stato, 'VALIDATO_MANUALE'); assert.equal(origini[0].salvato, false); }
    if (c.terminale) assert.equal(origini[0].fonte, 'OPENSTREETMAP_TERMINAL');
    if (c.approvata) assert.equal(r.risultati[0].motivo, 'GRUPPO_GIA_APPROVATO');
    console.log(JSON.stringify({ id: c.id, chiamateMotore, scrittureSimulate: aggiornamenti.length, queryTotali, verificheComune, verificheFrazione, risultati: r.risultati }));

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
