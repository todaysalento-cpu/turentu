
import {
  normalizzaLocalita
} from './ncc-locality-resolver.service.js';

import {
  PROVINCE_NCC,
  provinciaDaCodiceNcc
} from './ncc-catalogo-province.service.js';

// NCC_RISOLUZIONE_COMUNE_V293D6B

export async function risolviComuneNcc(db, input) {
  const testo = normalizzaLocalita(input);

  const esito = (stato, extra = {}) => ({
    stato,
    valido: stato === 'COMUNE_RICONOSCIUTO',
    originale: input,
    comune: null,
    provincia: null,
    codiceIstatComune: null,
    ...extra
  });

  if (!testo) return esito('COMUNE_NON_TROVATO');

  const { rows } = await db.query(`
    SELECT pro_com_t, comune, cod_prov
    FROM public.istat_comuni_2026_staging
  `);

  const cerca = nome => rows.filter(
    r => normalizzaLocalita(r.comune) === nome
  );

  const pubblica = r => ({
    comune: r.comune,
    codiceIstatComune: r.pro_com_t,
    provincia: provinciaDaCodiceNcc(r.cod_prov)
  });

  const esatti = cerca(testo);

  if (esatti.length === 1) {
    return esito(
      'COMUNE_RICONOSCIUTO',
      pubblica(esatti[0])
    );
  }

  if (esatti.length > 1) {
    return esito('COMUNE_AMBIGUO', {
      candidati: esatti.map(pubblica)
    });
  }

  const suffissi = PROVINCE_NCC.flatMap(p => [
    { testo: normalizzaLocalita(p.nome), provincia: p },
    { testo: normalizzaLocalita(p.sigla), provincia: p }
  ]).sort((a, b) => b.testo.length - a.testo.length);

  for (const s of suffissi) {
    if (!testo.endsWith(' ' + s.testo)) continue;

    const nome = testo.slice(
      0, -(s.testo.length + 1)
    ).trim();

    const candidati = cerca(nome);

    if (!candidati.length) continue;

    const compatibili = candidati.filter(
      r => Number(r.cod_prov) === s.provincia.codice
    );

    if (compatibili.length === 1) {
      return esito('COMUNE_RICONOSCIUTO', {
        ...pubblica(compatibili[0]),
        provinciaEsplicita: true
      });
    }

    if (compatibili.length > 1) {
      return esito('COMUNE_AMBIGUO', {
        candidati: compatibili.map(pubblica)
      });
    }

    return esito('PROVINCIA_NON_COMPATIBILE', {
      provinciaRichiesta: s.provincia,
      candidati: candidati.map(pubblica)
    });
  }

  return esito('COMUNE_NON_TROVATO');
}
