
import {
  PROVINCE_NCC
} from './ncc-catalogo-province.service.js';

// NCC_SUFFISSO_PROVINCIALE_V293E5A

export function estraiSuffissoProvincialeNcc(value) {
  const originale = String(value ?? '').trim();

  const province = [...PROVINCE_NCC].sort(
    (a, b) => b.nome.length - a.nome.length
  );

  for (const provincia of province) {
    const suffisso = ' ' + provincia.nome;

    if (
      originale.toLocaleLowerCase('it').endsWith(
        suffisso.toLocaleLowerCase('it')
      )
    ) {
      const riferimento = originale
        .slice(0, -suffisso.length)
        .trim();

      if (!riferimento) continue;

      // Non separare denominazioni introdotte
      // da preposizioni territoriali.

      if (
        /(?:^|\s)(?:di|del|della|dei|degli|delle|in|da|de)$/iu
          .test(riferimento)
      ) {
        continue;
      }

      return {
        originale,
        riferimento,
        provincia,
        suffissoRilevato: true
      };
    }
  }

  return {
    originale,
    riferimento: originale,
    provincia: null,
    suffissoRilevato: false
  };
}
