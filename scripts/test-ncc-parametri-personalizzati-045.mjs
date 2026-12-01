
import assert from 'node:assert/strict';
import {
  verificaItinerarioNcc
} from '../services/ncc-aggregazione.service.js';

const MIN = 60000;
const data = ora => '2026-11-26T' + ora + ':00Z';
const riferimento = Date.parse(data('00:00'));

const routing = {
  async tratta(a, b) {
    const km = a === b ? 0 : 30;
    return {
      distanzaKm: km,
      durataMs: km * MIN
    };
  },
  async matrix(a, destinazioni) {
    return Promise.all(
      destinazioni.map(b => this.tratta(a, b))
    );
  }
};

const parametri = {
  finestreDaVolo: true,
  anticipoAeroportoMinuti: 120,
  anticipoExtraAeroportoMinuti: 45,
  preparazioneArrivoAeroportoMinuti: 50,
  attesaPasseggeroAeroportoMinuti: 20,
  durataFermataMinuti: 5,
  raggioKm: 8,
  deviazioneMassima: 0.35,
  tempoAggiuntivoMinuti: 25
};

const opzioni = {
  finestreTemporali: true
};

const base = {
  id: 1,
  passeggeri: 1,
  volo_aeroporto: 'BDS',
  volo_programmato_il: data('10:00'),
  prelievo_il: data('06:00')
};

const arrivo = await verificaItinerarioNcc(
  [{
    ...base,
    origine: 'BDS',
    destinazione: 'Lecce',
    volo_direzione: 'arrivo'
  }],
  routing, 4, parametri, riferimento, opzioni
);

assert.ok(arrivo);

assert.equal(
  Date.parse(arrivo.inizio),
  Date.parse(data('10:50'))
);

assert.equal(
  Date.parse(arrivo.flessibilitaTemporale.inizioMassimo),
  Date.parse(data('11:10'))
);

console.log('PASS: preparazione arrivo 50 minuti');
console.log('PASS: attesa passeggero 20 minuti');

const partenza = await verificaItinerarioNcc(
  [{
    ...base,
    origine: 'Lecce',
    destinazione: 'BDS',
    volo_direzione: 'partenza'
  }],
  routing, 4, parametri, riferimento, opzioni
);

assert.ok(partenza);

assert.equal(
  Date.parse(partenza.fermate.at(-1).orario),
  Date.parse(data('07:15'))
);

assert.equal(
  Date.parse(partenza.inizio),
  Date.parse(data('06:40'))
);

console.log('PASS: anticipo aeroporto 120 minuti');
console.log('PASS: anticipo extra 45 minuti');
console.log('PASS: durata fermata 5 minuti');

console.log('TEST PARAMETRI TEMPORALI SUPERATO');
