
/**
 * TURENTU - NCC Catalogo province
 * NCC_CATALOGO_PROVINCE_V293D6A
 *
 * Copertura iniziale: Puglia.
 * Estensibile alle altre regioni italiane.
 */

import {
  normalizzaLocalita
} from './ncc-locality-resolver.service.js';

export const PROVINCE_NCC = Object.freeze([
  Object.freeze({ codice: 71, sigla: 'FG', nome: 'Foggia' }),
  Object.freeze({ codice: 72, sigla: 'BA', nome: 'Bari' }),
  Object.freeze({ codice: 73, sigla: 'TA', nome: 'Taranto' }),
  Object.freeze({ codice: 74, sigla: 'BR', nome: 'Brindisi' }),
  Object.freeze({ codice: 75, sigla: 'LE', nome: 'Lecce' }),
  Object.freeze({
    codice: 110,
    sigla: 'BT',
    nome: 'Barletta-Andria-Trani'
  })
]);

export function riconosciProvinciaNcc(value) {
  const chiave = normalizzaLocalita(value);

  if (!chiave) return null;

  return PROVINCE_NCC.find(p =>
    normalizzaLocalita(p.sigla) === chiave ||
    normalizzaLocalita(p.nome) === chiave
  ) ?? null;
}

export function provinciaDaCodiceNcc(codice) {
  return PROVINCE_NCC.find(
    p => p.codice === Number(codice)
  ) ?? null;
}

export function verificaProvinciaNcc(
  codiceProvincia,
  provinciaRichiesta
) {
  const effettiva = provinciaDaCodiceNcc(codiceProvincia);
  const richiesta = riconosciProvinciaNcc(provinciaRichiesta);

  if (!effettiva || !richiesta) {
    return {
      valido: false,
      stato: 'PROVINCIA_NON_VERIFICABILE',
      richiesta,
      effettiva
    };
  }

  const valido = richiesta.codice === effettiva.codice;

  return {
    valido,
    stato: valido
      ? 'PROVINCIA_COERENTE'
      : 'PROVINCIA_NON_COMPATIBILE',
    richiesta,
    effettiva
  };
}
