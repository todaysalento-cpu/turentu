
import assert from 'node:assert/strict';
import {
  creaGeocodingNcc,
  NCC_GEO_LIMITS
} from '../services/ncc-geocoding.service.js';
import {
  creaGeografiaGuardNcc
} from '../services/ncc-geografia-guard.service.js';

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
    gid: 515,
    loc_id: 'TEST_VANZE',
    nome: 'Vanze',
    tipo_loc: 1,
    codice_istat_comune: '075093',
    comune_ufficiale: 'Vernole'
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
  indirizzo: 'Via Alessandro Volta, 4, Castromediano, Cavallino LE',
  comune: 'Cavallino',
  istat: '075020',
  frazione: 'Castromediano',
  gid: 124,
  strada: 'Via Alessandro Volta',
  civico: '4',
  atteso: true
};

const casi = [
  { ...base, id: 'T24' },
  {
    ...base, id: 'T25',
    indirizzo: 'Via Alessandro Volta, 4, Castromediano, Cavallino Lecce'
  },
  {
    ...base, id: 'T26',
    indirizzo: 'Via Antonio Vivaldi 8 (GIORGILORIO), Lecce',
    atteso: false,
    blocco: true,
    motivo: 'COMUNI_IN_CONFLITTO'
  },
  {
    ...base, id: 'T27',
    indirizzo: 'Via Acquarica, 3, Vanze, LE',
    comune: 'Vernole',
    istat: '075093',
    frazione: 'Vanze',
    gid: 515,
    strada: 'Via Acquarica',
    civico: '3'
  },
  {
    ...base, id: 'T28',
    istatRilevato: '075035',
    atteso: false
  },
  {
    ...base, id: 'T29',
    fuoriFrazione: true,
    atteso: false
  },
  {
    ...base, id: 'T30',
    indirizzo: 'SP 10 CAVALLINO LEQUILE, N 23, Cavallino',
    strada: 'SP 10',
    civico: '23',
    parziale: true,
    atteso: false
  },
  {
    ...base, id: 'T31',
    erroreDb: true,
    atteso: false,
    blocco: true
  },
  {
    ...base, id: 'T32',
    comuneEsplicito: 'Lecce',
    comuneRilevato: 'Lecce',
    istatRilevato: '075035',
    atteso: false,
    blocco: true
  }
];

casi.push(
  { ...base, id: 'T33', comuneEsplicito: 'Cavallino' },
  { ...base, id: 'T34', comuneEsplicito: 'Cavallino LE' },
  { ...base, id: 'T35', comuneEsplicito: 'Cavallino', fuoriFrazione: true, atteso: false },
  { ...base, id: 'T36', comuneEsplicito: 'Cavallino', istatRilevato: '075035', atteso: false }
);

casi.push(
  { ...base, id: 'T37', indirizzo: 'Via Alessandro Volta 4, Castromediano, Cavallino LE' },
  { ...base, id: 'T38', indirizzo: 'Via Alessandro Volta 4 (ingresso posteriore), Castromediano, Cavallino LE', atteso: false },
  { ...base, id: 'T39', indirizzo: 'Via Alessandro Volta, 4 (ingresso posteriore), Castromediano, Cavallino LE', atteso: false },
  { ...base, id: 'T40', indirizzo: 'Via Alessandro Volta 4 - BAR MISS, Castromediano, Cavallino LE', atteso: false },
  { ...base, id: 'T41', indirizzo: 'Via Alessandro Volta 4 / Via Roma 8, Castromediano, Cavallino LE', atteso: false },
  { ...base, id: 'T42', indirizzo: 'Via Alessandro Volta 4 (Castromediano), Cavallino LE' },
  { ...base, id: 'T43', indirizzo: 'Via Alessandro Volta 4, Castromediano, Cavallino LE (ingresso laterale)', atteso: false }
);

casi.push(
  { ...base, id: 'T44', indirizzo: 'Via Alessandro Volta 4 (Castromediano) (ingresso posteriore), Cavallino LE', atteso: false },
  { ...base, id: 'T45', indirizzo: 'Via Alessandro Volta 4 (Castromediano) / Via Roma 8, Cavallino LE', atteso: false },
  { ...base, id: 'T46', indirizzo: 'Via Alessandro Volta 4 (Cavallino), Castromediano, Cavallino LE' }
);

let passati = 0;
let falliti = 0;

for (const c of casi) {
  let chiamate = 0;
  let verificheComune = 0;
  const verificheGid = [];
  const queryGoogle = [];
  const sconosciute = [];

  const db = {
    async query(sql, params = []) {
      if (sql.includes('AS punto_nella_localita')) {
        const gid = Number(params[0]);
        verificheGid.push(gid);
        const l = localita.find(x => x.gid === gid);

        return {
          rows: l ? [{
            ...l,
            localita_valida: true,
            comune_valido: true,
            punto_nella_localita: !c.fuoriFrazione,
            punto_nel_comune: true,
            area_fuori_m2: 0
          }] : []
        };
      }

      if (sql.includes('FROM public.localita_istat_alias')) {
        return { rows: [] };
      }

      if (sql.includes('FROM public.localita_istat_2021')) {
        return { rows: localita };
      }

      if (sql.includes('FROM public.istat_comuni_2026_staging')) {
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

      if (sql.includes('FROM public.pixel_confini_comunali')) {
        verificheComune++;

        return {
          rows: [{
            codice_istat_comune: c.istatRilevato ?? c.istat,
            nome_comune: c.comuneRilevato ?? c.comune,
            anno_riferimento: 2026
          }]
        };
      }

      if (sql.includes('FROM public.territorial_osm_strade_attive')) {
        return { rows: [] };
      }

      sconosciute.push(sql);
      throw new Error('QUERY MOCK NON PREVISTA');
    }
  };

  const componente = (nome, tipo, breve = nome) => ({
    long_name: nome,
    short_name: breve,
    types: [tipo]
  });

  const risultatoGoogle = {
    place_id: 'TEST_' + c.id,
    formatted_address:
      `${c.strada} ${c.civico}, ${c.comune}, Italia`,
    types: ['street_address'],
    partial_match: c.parziale ?? false,
    address_components: [
      componente(c.civico, 'street_number'),
      componente(c.strada, 'route'),
      componente(c.frazione, 'locality'),
      componente(c.comune, 'administrative_area_level_3'),
      componente('Italia', 'country', 'IT')
    ],
    geometry: {
      location: { lat: 40.35, lng: 18.17 },
      location_type: 'ROOFTOP'
    }
  };

  const limits = {
    ...NCC_GEO_LIMITS,
    maxGeocoding: 20,
    maxPlaces: 10,
    timeoutMs: 1000,
    deadlineMs: 10000
  };

  const guard = creaGeografiaGuardNcc({
    signal: new AbortController().signal,
    limits
  });

  const geocoder = creaGeocodingNcc(db, {
    guard,
    limits,
    apiKey: 'TEST_ONLY',
    fetchImpl: async url => {
      chiamate++;
      const u = new URL(url);
      const geo = u.hostname === 'maps.googleapis.com';

      if (geo) {
        queryGoogle.push(u.searchParams.get('address'));
      } else {
        assert.equal(u.hostname, 'places.googleapis.com');
      }

      return {
        ok: true,
        status: 200,
        async json() {
          return geo
            ? { status: 'OK', results: [risultatoGoogle] }
            : { places: [] };
        }
      };
    }
  });

  try {
    const r = await geocoder.validaPunto(
      c.indirizzo,
      c.comuneEsplicito ?? null
    );

    console.log(JSON.stringify({
      id: c.id,
      valido: r.valido,
      stato: r.stato,
      motivo: r.motivo,
      amministrazione: r.amministrazione?.stato,
      comune: r.amministrazione?.comune,
      istat: r.amministrazione?.codiceIstatComune,
      gid: r.amministrazione?.localita?.gid,
      chiamate,
      verificheComune,
      verificheGid,
      queryGoogle
    }));

    assert.equal(sconosciute.length, 0);
    assert.equal(r.valido, c.atteso);

    if (c.atteso) {
      assert.equal(r.stato, 'VALIDATO_AUTO');
      assert.equal(r.amministrazione?.comune, c.comune);
      assert.equal(r.amministrazione?.codiceIstatComune, c.istat);
      assert.equal(r.amministrazione?.localita?.gid, c.gid);
      assert.ok(verificheGid.includes(c.gid));
      assert.ok(verificheComune > 0);
      assert.equal(r.punto?.civicoCoerente, true);
      assert.ok(queryGoogle.some(q =>
        q?.includes(c.comune) && q?.includes(c.frazione)
      ));
    }

    if (c.blocco) {
      assert.equal(chiamate, 0);
    }

    if (c.motivo) {
      assert.equal(r.motivo, c.motivo);
    }

    if (['T28', 'T29', 'T35', 'T36'].includes(c.id)) {
      assert.ok(verificheComune > 0);
      assert.ok(verificheGid.includes(c.gid));
      assert.notEqual(r.stato, 'ERRORE_API');
    }

    if (['T29', 'T35'].includes(c.id)) {
      assert.equal(r.motivo, 'COORDINATE_FUORI_DALLA_LOCALITA_ATTESA');
      assert.equal(r.suggerito, null);
      assert.equal(r.suggerimentoSospeso, true);
      assert.equal(r.candidati.length, 0);
      assert.ok(r.esclusi.some(x => x.motivoEsclusione === 'COORDINATE_FUORI_DALLA_LOCALITA_ATTESA'));
    }

    if (['T28', 'T36'].includes(c.id)) {
      console.log('DIAGNOSTICA ISTAT', c.id, JSON.stringify({esclusi:r.esclusi,nonVerificabili:r.nonVerificabili,candidati:r.candidati,verificaStrada:r.verificaStrada}, null, 2));
      assert.equal(r.stato, 'FUORI_COMUNE');
      assert.equal(r.suggerito, null);
      assert.equal(r.candidati.length, 0);
      assert.ok(r.esclusi.some(x => x.motivoEsclusione === 'CODICE_ISTAT_NON_COMPATIBILE'));
    }

    if (c.id === 'T30') {
      assert.ok(chiamate > 0);
      assert.notEqual(r.stato, 'ERRORE_API');
    }

    if (c.erroreDb) {
      assert.ok([
        'ERRORE_API',
        'DA_VERIFICARE',
        'DA_ELABORARE'
      ].includes(r.stato));
    }

    // NCC_TEST_SICUREZZA_NOTE_V294A55
    if (['T38', 'T39', 'T40', 'T41', 'T43', 'T44', 'T45'].includes(c.id)) {
      assert.equal(r.valido, false);
      assert.equal(r.stato, 'AMBIGUO');
      assert.equal(r.motivo, 'INDIRIZZO_CON_NOTE_O_ALTERNATIVE');
      assert.equal(r.punto ?? null, null);
      assert.equal(r.suggerito, null);
      assert.equal(r.suggerimentoSospeso, true);
      assert.ok(chiamate > 0);
      assert.ok(verificheComune > 0);
      assert.ok(verificheGid.includes(c.gid));
      assert.equal(r.amministrazione?.codiceIstatComune, c.istat);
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
