
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.JWT_SECRET =
  randomBytes(48).toString('hex');

const { salvaParametriPianificatore } =
  await import(
    '../services/ncc-import-planner.service.js'
  );

const base = {
  tolleranzaMinuti: 20,
  obiettivoRiempimento: 75,
  prioritaVolo: true
};

const personalizzati = {
  anticipoAeroportoMinuti: 120,
  anticipoExtraAeroportoMinuti: 45,
  preparazioneArrivoAeroportoMinuti: 50,
  attesaPasseggeroAeroportoMinuti: 20,
  durataFermataMinuti: 5,
  raggioKm: 8,
  deviazioneMassima: 0.35
};

let chiamate = [];

const pool = {
  async query(sql, args) {
    chiamate.push({ sql, args });

    return {
      rows: [{ ...base, ...personalizzati }]
    };
  }
};

const risultato =
  await salvaParametriPianificatore(
    pool, 2, { ...base, ...personalizzati }
  );

assert.equal(chiamate.length, 1);
assert.equal(chiamate[0].args.length, 18);
assert.equal(chiamate[0].args[0], 2);

assert.deepEqual(
  chiamate[0].args.slice(11),
  [120, 45, 50, 20, 5, 8, 0.35]
);

assert.deepEqual(
  risultato,
  { ...base, ...personalizzati }
);

console.log('PASS: trasmissione sette parametri SQL');
console.log('PASS: identificazione operatore');

chiamate = [];

await salvaParametriPianificatore(
  pool, 2, base
);

assert.deepEqual(
  chiamate[0].args.slice(11),
  Array(7).fill(null)
);

console.log('PASS: compatibilita richieste precedenti');

const invalidi = [
  ['anticipoAeroportoMinuti', -1],
  ['anticipoExtraAeroportoMinuti', 1441],
  ['preparazioneArrivoAeroportoMinuti', 2.5],
  ['attesaPasseggeroAeroportoMinuti', null],
  ['durataFermataMinuti', -1],
  ['raggioKm', 1001],
  ['deviazioneMassima', 1.01]
];

for (const [nome, valore] of invalidi) {
  chiamate = [];

  await assert.rejects(() =>
    salvaParametriPianificatore(
      pool, 2, {
        ...base,
        [nome]: valore
      }
    )
  );

  assert.equal(chiamate.length, 0);

  console.log('PASS: rifiuto valore invalido', nome);
}

console.log('TEST API PARAMETRI 045 SUPERATO');
