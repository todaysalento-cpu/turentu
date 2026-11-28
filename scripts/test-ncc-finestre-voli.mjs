import assert from 'node:assert/strict';
import { ottimizzaMissioniNcc } from '../services/ncc-ottimizzatore.service.js';
import { aggregaPrenotazioniNcc, verificaItinerarioNcc } from '../services/ncc-aggregazione.service.js';
import { creaCatalogoAdattivoNcc } from '../services/ncc-catalogo-adattivo.service.js';

const data = ora => '2026-11-26T' + ora + ':00Z';
const riferimento = Date.parse(data('00:00'));
const minuti = 60000;
const rete = { BDS: 0, Lecce: 30, Monteroni: 35, Cavallino: 40 };
const routing = {
  async tratta(a, b) {
    const distanzaKm = Math.abs(rete[a] - rete[b]);
    return { distanzaKm, durataMs: distanzaKm * minuti };
  },
  async matrix(a, destinazioni) { return Promise.all(destinazioni.map(b => this.tratta(a, b))); },
  async vicini() { throw new Error('Filtro geografico legacy applicato ai voli'); }
};
const parametri = { finestreDaVolo: true, attesaMassimaMinuti: 120, durataMassimaMissioneMinuti: 480, costiVeicoli: { 1: 0.75 } };
const opzioni = { finestreTemporali: true };
const flotta = [{ id: 1, posti_totali: 4, tipo: 'van', lat: 40.6, lon: 17.9 }];
const arrivi = [
  { id: 1, destinazione: 'Lecce', volo_programmato_il: data('07:50'), prelievo_il: data('13:00') },
  { id: 2, destinazione: 'Monteroni', volo_programmato_il: data('08:15'), prelievo_il: data('16:00') },
  { id: 3, destinazione: 'Cavallino', volo_programmato_il: data('08:20'), prelievo_il: null }
].map(row => ({ ...row, origine: 'BDS', volo_direzione: 'arrivo', volo_aeroporto: 'BDS', passeggeri: 1 }));
const arrivo = await verificaItinerarioNcc(arrivi.slice(0, 2), routing, 4, parametri, riferimento, opzioni);
assert.equal(Date.parse(arrivo.inizio), Date.parse(data('08:55')));
assert.equal(Date.parse(arrivo.flessibilitaTemporale.inizioMassimo), Date.parse(data('09:00')));
const modificata = { ...arrivi[1], volo_aggiornato_il: '2026-11-28T08:25:00Z' };
assert.deepEqual(await verificaItinerarioNcc([arrivi[0], modificata], routing, 4, parametri, riferimento, opzioni), arrivo);
const partenza = await verificaItinerarioNcc([{
  ...arrivi[0], origine: 'Lecce', destinazione: 'BDS', volo_direzione: 'partenza',
  volo_programmato_il: data('10:00')
}], routing, 4, parametri, riferimento, opzioni);
assert.equal(Date.parse(partenza.inizio), Date.parse(data('07:28')));
assert.equal(partenza.fermate[0].prelievo, partenza.fermate[0].orario);
assert.equal(Date.parse(partenza.fermate.at(-1).orario), Date.parse(data('08:00')));
const aggregazione = await aggregaPrenotazioniNcc(arrivi, routing, flotta, parametri, riferimento, opzioni);
for (const ids of ['1,2', '2,3', '1,2,3']) {
  assert.ok(aggregazione.alternativeVolo.some(proposta => proposta.prenotazioni.join(',') === ids), ids);
}
const catalogo = await creaCatalogoAdattivoNcc({
  prenotazioni: arrivi, proposte: aggregazione.proposte, alternativeVolo: aggregazione.alternativeVolo,
  veicoli: flotta, routing, parametri, riferimento
});
assert.ok(catalogo.servizi.some(servizio => servizio.prenotazioni.join(',') === '1,2'));
assert.ok(catalogo.servizi.some(servizio => servizio.prenotazioni.join(',') === '2,3'));
assert.ok(catalogo.servizi.some(servizio => servizio.prenotazioni.join(',') === '1,2,3'));
console.log('OK: finestre dei voli, data di modifica ignorata e alternative sovrapposte nel catalogo CP-SAT');

const flottaEstesa = Array.from({ length: 23 }, (_, i) => ({ ...flotta[0], id: i + 1 }));
const oltreLimite = await aggregaPrenotazioniNcc(arrivi, routing, flottaEstesa, parametri, riferimento, opzioni);
assert.deepEqual(oltreLimite.alternativeVolo, []);
assert.ok(oltreLimite.proposte.length > 0);

const arrivoTardivo = { ...arrivi[0], volo_programmato_il: data('22:00') };
const { proposte: notturne } = await aggregaPrenotazioniNcc(
  [arrivoTardivo], routing, flotta, parametri, riferimento, opzioni
);
const mezzo = { id: 1, posti_totali: 4, tipo: 'van', localita: 'Lecce' };
const opzioniMissione = { schedulazioneTemporale: true, prefetch: false };
const pianoNotturno = await ottimizzaMissioniNcc(
  notturne, [mezzo], routing, parametri, new Set(), opzioniMissione
);
assert.equal(pianoNotturno.missioni.length, 1);
assert.equal(pianoNotturno.missioni[0].giorno, '2026-11-26');
const pianoOccupato = await ottimizzaMissioniNcc(
  notturne, [mezzo], routing, parametri, new Set(['2026-11-27/1']), opzioniMissione
);
assert.equal(pianoOccupato.missioni.length, 0);
console.log('OK: arrivo oltre mezzanotte e impegni del giorno successivo');
