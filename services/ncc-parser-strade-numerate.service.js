
 // NCC_PARSER_STRADE_NUMERATE_V293F4B

export function analizzaStradaNumerataNcc(value) {
  const originale = String(value ?? '').trim();

  const base = {
    originale,
    riconosciuta: false,
    tipo: null,
    numero: null,
    ref: null,
    denominazione: null,
    civico: null,
    chilometrica: null,
    richiedeApprofondimento: true,
    autorizzaValidazioneAutomatica: false,
    puntoPrelievo: null
  };

  const m = originale.match(
    /^(SP|SS|S\.P\.|S\.S\.|Strada\s+Provinciale|Strada\s+Statale|Provinciale|Statale)\s*(\d+[a-z]?)(?=$|[\s,])/iu
  );

  if (!m) {
    return {
      ...base,
      stato: 'NON_STRADA_NUMERATA'
    };
  }

  const tipo =
    /^(?:SS|S\.S\.|Strada\s+Statale|Statale)$/iu
      .test(m[1])
      ? 'SS'
      : 'SP';

  const numero = m[2].toUpperCase();

  let residuo = originale
    .slice(m[0].length)
    .trim();

  const esito = (stato, extra = {}) => ({
    ...base,
    riconosciuta: true,
    tipo,
    numero,
    ref: tipo + numero,
    stato,
    ...extra
  });

  // I riferimenti chilometrici non sono civici.

  const km = residuo.match(
    /(?:^|[\s,])(?:km|chilometro)\.?\s*(\d+(?:[.,]\d+|\s*\+\s*\d{1,3})?)$/iu
  );

  if (km) {
    const denominazione = residuo
      .slice(0, km.index)
      .replace(/[\s,]+$/, '')
      .trim();

    return esito(
      'RIFERIMENTO_CHILOMETRICO',
      {
        denominazione: denominazione || null,
        chilometrica: km[1]
      }
    );
  }

  // Un riferimento chilometrico non riconosciuto
  // impedisce l'estrazione del civico.

  if (/\b(?:km|chilometro)\b/iu.test(residuo)) {
    return esito(
      'RIFERIMENTO_CHILOMETRICO_AMBIGUO',
      { residuo }
    );
  }

  // Civico esplicito: N 23, N. 23, civico 23.

  const esplicito = residuo.match(
    /(?:^|[\s,])(?:n\.?|n°|numero|civico)\s*(\d+\s*[a-z]?(?:\/[a-z0-9]+)?)$/iu
  );

  // Civico separato mediante virgola.

  const separato = residuo.match(
    /,\s*(\d+\s*[a-z]?(?:\/[a-z0-9]+)?)$/iu
  );

  const civicoMatch = esplicito ?? separato;

  let civico = null;

  if (civicoMatch) {
    civico = civicoMatch[1]
      .replace(/\s+/g, '')
      .toUpperCase();

    residuo = residuo
      .slice(0, civicoMatch.index)
      .trim();
  }

  const denominazione = residuo
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .trim();

  if (
    /\d/u.test(denominazione) ||
    /[,;()]/u.test(denominazione)
  ) {
    return esito(
      'COMPONENTI_STRADALI_AMBIGUE',
      { residuo: denominazione }
    );
  }

  return esito(
    civico
      ? 'STRADA_NUMERATA_CON_CIVICO'
      : 'STRADA_NUMERATA_SENZA_CIVICO',
    {
      denominazione: denominazione || null,
      civico
    }
  );
}
