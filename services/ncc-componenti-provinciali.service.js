
import {
  riconosciProvinciaNcc
} from './ncc-catalogo-province.service.js';

// NCC_COMPONENTI_PROVINCIALI_V293E4A

export function estraiProvinceNcc(riferimenti) {
  const province = [];
  const territori = [];
  const parentetici = [];
  const sconosciute = [];

  function aggiungiProvincia(value) {
    const p = riconosciProvinciaNcc(value);

    if (p) {
      province.push(p);
      return true;
    }

    if (/^[A-Z]{2}$/.test(value)) {
      sconosciute.push(value);
      return true;
    }

    return false;
  }

  for (const riferimento of riferimenti) {
    let testo = String(riferimento).trim();

    if (!testo) continue;

    // Sigla provinciale autonoma.
    if (/^[A-Z]{2}$/.test(testo)) {
      aggiungiProvincia(testo);
      continue;
    }

    // Riferimenti tra parentesi.
    testo = testo.replace(
      /\(([^)]+)\)/g,
      (_, contenuto) => {
        const valore = contenuto.trim();

        if (!aggiungiProvincia(valore)) {
          parentetici.push(valore);
        }

        return ' ';
      }
    ).trim();

    // Sigla provinciale finale.
    const suffisso = testo.match(
      /\s+([A-Z]{2})$/
    );

    if (suffisso) {
      aggiungiProvincia(suffisso[1]);

      testo = testo
        .slice(0, suffisso.index)
        .trim();
    }

    if (testo) territori.push(testo);
  }

  const uniche = [
    ...new Map(
      province.map(p => [p.codice, p])
    ).values()
  ];

  const stato = uniche.length > 1
    ? 'PROVINCE_IN_CONFLITTO'
    : sconosciute.length
      ? 'PROVINCIA_NON_VERIFICABILE'
      : 'COMPONENTI_PROVINCIALI_ESTRATTE';

  return {
    stato,
    valido:
      stato === 'COMPONENTI_PROVINCIALI_ESTRATTE',
    provincia:
      uniche.length === 1 ? uniche[0] : null,
    province: uniche,
    territori,
    parentetici,
    sconosciute
  };
}
