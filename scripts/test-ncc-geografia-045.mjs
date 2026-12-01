
import assert from 'node:assert/strict';

import {
  aggregaPrenotazioniNcc,
  verificaItinerarioNcc
} from '../services/ncc-aggregazione.service.js';

const MIN = 60000;
const riferimento = Date.parse(
  '2026-11-26T00:00:00Z'
);

const rete = {
  A: 0,
  B: 30,
  C: 38
};

const raggi = [];

const routing = {
  async tratta(a, b) {
    const km = Math.abs(rete[a] - rete[b]);

    return {
      distanzaKm: km,
      durataMs: km * MIN
    };
  },

  async matrix(a, destinazioni) {
    return Promise.all(
      destinazioni.map(b => this.tratta(a, b))
    );
  },

  async vicini(a, b, raggio) {
    raggi.push(raggio);

    return Math.abs(
      rete[a] - rete[b]
    ) <= raggio;
  }
};

const prenotazioni = [
  {
    id: 1,
    origine: 'A',
    destinazione: 'B',
    passeggeri: 1,
    prelievo_il: '2026-11-26T10:00:00Z'
  },
  {
    id: 2,
    origine: 'A',
    destinazione: 'C',
    passeggeri: 1,
    prelievo_il: '2026-11-26T10:00:00Z'
  }
];

const flotta = [{
  id: 1,
  posti_totali: 4,
  tipo: 'van',
  lat: 40.6,
  lon: 17.9
}];

const parametri = {
  finestreDaVolo: false,
  tolleranzaMinuti: 20,
  tempoAggiuntivoMinuti: 25,
  deviazioneMassima: 0.25
};

const opzioni = {
  finestreTemporali: true
};

for (const raggioKm of [5, 10]) {
  raggi.length = 0;

  const risultato = await aggregaPrenotazioniNcc(
    prenotazioni,
    routing,
    flotta,
    { ...parametri, raggioKm },
    riferimento,
    opzioni
  );

  assert.ok(raggi.length > 0);

  assert.ok(
    raggi.every(r => r === raggioKm)
  );

  const aggregato = risultato.proposte.some(
    p => p.prenotazioni.length === 2
  );

  assert.equal(aggregato, raggioKm === 10);

  console.log(
    'PASS: raggio', raggioKm,
    'km - aggregazione:', aggregato
  );
}

const routingDeviazione = {
  async tratta(a, b) {
    const km = a === b ? 0 :
      (a === 'A' && b === 'B') ||
      (a === 'A' && b === 'C') ? 30 : 6;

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

for (const deviazioneMassima of [0.10, 0.25]) {
  const risultato = await verificaItinerarioNcc(
    prenotazioni,
    routingDeviazione,
    4,
    { ...parametri, deviazioneMassima },
    riferimento,
    opzioni
  );

  assert.equal(
    Boolean(risultato),
    deviazioneMassima === 0.25
  );

  console.log(
    'PASS: deviazione massima',
    deviazioneMassima * 100 + '%'
  );
}

console.log('TEST GEOGRAFIA 045 SUPERATO');
