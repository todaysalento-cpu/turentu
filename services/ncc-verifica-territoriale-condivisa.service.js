
import {
  risolviAmministrazioneNcc
} from './ncc-risoluzione-amministrativa.service.js';

import {
  verificaComuneNcc,
  verificaLocalitaIstatNcc
} from './ncc-validazione-territoriale.service.js';

// NCC_VERIFICA_TERRITORIALE_CONDIVISA_V294A62

export async function verificaTerritorioCondivisoNcc(
  db,
  { indirizzo, lat, lon },
  { guard = null } = {}
) {
  const esito = (stato, extra = {}) => ({
    valido: false,
    stato,
    ...extra
  });

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180 ||
    (lat === 0 && lon === 0)
  ) {
    return esito('COORDINATE_NON_VALIDE');
  }

  if (
    typeof indirizzo !== 'string' ||
    !indirizzo.trim()
  ) {
    return esito('INDIRIZZO_NON_VALIDO');
  }

  const attendi = async fn => {
    guard?.verifica();

    const risultato = guard
      ? await guard.attendi(fn)
      : await fn();

    guard?.verifica();

    return risultato;
  };

  const dbControllato = {
    query: (...args) =>
      attendi(() => db.query(...args))
  };

  try {
    const amministrazione = await attendi(
      () => risolviAmministrazioneNcc(
        dbControllato,
        indirizzo
      )
    );

    if (
      amministrazione.valido !== true ||
      !amministrazione.comune ||
      !amministrazione.codiceIstatComune
    ) {
      return esito(
        amministrazione.stato ??
          'TERRITORIO_NON_VERIFICABILE',
        { amministrazione }
      );
    }

    const codice = String(
      amministrazione.codiceIstatComune
    );

    const comune = await attendi(
      () => verificaComuneNcc(dbControllato, {
        lat,
        lon,
        comuneAtteso: amministrazione.comune
      })
    );

    const base = {
      amministrazione,
      comune,
      codiceIstatComune: codice,
      localitaGid:
        amministrazione.localita?.gid ?? null
    };

    if (comune.valido !== true) {
      return esito(comune.stato, base);
    }

    if (
      String(comune.comuneRilevato?.codiceIstat) !==
      codice
    ) {
      return esito(
        'CODICE_ISTAT_NON_COMPATIBILE',
        base
      );
    }

    let localita = null;

    if (amministrazione.localita) {
      const gid = amministrazione.localita.gid;

      if (
        gid == null ||
        !Number.isInteger(Number(gid)) ||
        Number(gid) <= 0
      ) {
        return esito(
          'LOCALITA_NON_VERIFICABILE',
          base
        );
      }

      localita = await attendi(
        () => verificaLocalitaIstatNcc(
          dbControllato,
          { gid, lat, lon }
        )
      );

      if (localita.valido !== true) {
        return esito(localita.stato, {
          ...base,
          localita
        });
      }

      if (
        String(localita.localita?.codiceIstatComune) !==
          codice ||
        String(localita.localita?.gid) !== String(gid)
      ) {
        return esito(
          'LOCALITA_NON_COMPATIBILE',
          { ...base, localita }
        );
      }
    }

    guard?.verifica();

    return {
      ...base,
      valido: true,
      stato: localita
        ? 'LOCALITA_COMPATIBILE'
        : 'COMUNE_COHERENTE',
      localita,
      precisioneTerritoriale: localita
        ? 'LOCALITA'
        : 'COMUNE'
    };

  } catch (error) {
    guard?.verifica();

    return esito(
      'CATALOGO_TERRITORIALE_NON_DISPONIBILE'
    );
  }
}
