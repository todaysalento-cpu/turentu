import { assegnaScadenzaGeograficaNcc } from './ncc-sicurezza-riuso.service.js';
import { verificaRiusoCacheNcc } from './ncc-sicurezza-riuso.service.js';

import {
  statoPuntoGeograficoNcc
} from './ncc-geografia-stato.service.js';

import {
  risolviCatalogoNcc
} from './ncc-catalogo-luoghi.service.js';

// NCC_GEO_ANTI_BYPASS_V2902E2D2B

export function creaRiutilizzoGeograficoNcc(
  db,
  geografia,
  guard
) {
  const cache = new Map();
  const cacheCatalogo = new Map();
  const inCorso = new Map();
  let operatoreSessione;

  const stats = {
    riutilizzatiAuto: 0,
    riutilizzatiManuali: 0,
    riutilizzatiCatalogo: 0,
    manualiDaRiconfermare: 0,
    nuoveElaborazioni: 0,
    cacheHit: 0,
    automaticiScaduti: 0,
    automaticiNonUtilizzabili: 0,
    catalogoDaRivalutare: 0,
    controlliCatalogo: 0,
    cacheHitCatalogo: 0,
    blocchiCatalogo: 0,
    vincoliCatalogoRiutilizzati: 0
  };

  async function resolverCatalogo(
    database,
    indirizzo,
    ruolo,
    operatore
  ) {
    guard.verifica();

    const chiave = JSON.stringify([
      indirizzo,
      ruolo,
      operatore
    ]);

    // NCC_V294_A65_CATALOGO_SEMPRE_AGGIORNATO
    stats.controlliCatalogo++;

    const risultato = await risolviCatalogoNcc(
      database,
      indirizzo,
      ruolo,
      operatore
    );

    guard.verifica();

    cacheCatalogo.set(chiave, risultato);

    return risultato;
  }

  async function valida(row, ruolo) {
    guard.verifica();

    if (!['origine', 'destinazione'].includes(ruolo)) {
      throw new Error('Ruolo non valido');
    }

    // NCC_V294_CF_OPERATORE
    const operatore = row.operatore_id == null ? null : String(row.operatore_id);
    if (operatoreSessione === undefined) operatoreSessione = operatore;
    if (operatoreSessione !== operatore) throw new Error('NCC_OPERATORE_SESSIONE_NON_COMPATIBILE');
    const indirizzo = row[ruolo];

    const stato = row[ruolo + '_stato_geo'];

    const verifica = await guard.attendi(
      () => statoPuntoGeograficoNcc(
        db,
        row,
        ruolo,
        {
          risolviCatalogo: resolverCatalogo,
          guard
        }
      )
    );

    guard.verifica();

    if (verifica.utilizzabile) {

      // NCC_PRECISIONE_STRADA_V2
      const dettaglio =
        row[ruolo + '_dettaglio_geo'] ?? {};

      const posizioneIndicativa =
        stato === 'VALIDATO_MANUALE' &&
        dettaglio.precisione === 'STRADA' &&
        dettaglio.posizioneIndicativa === true &&
        dettaglio.confermatoDaOperatore === true;

      if (verifica.puntoOperativoId != null) {
        stats.vincoliCatalogoRiutilizzati++;
      }
      if (stato === 'VALIDATO_AUTO') {
        stats.riutilizzatiAuto++;
      }

      if (stato === 'VALIDATO_MANUALE') {
        stats.riutilizzatiManuali++;
      }

      if (stato === 'VALIDATO_CATALOGO') {
        stats.riutilizzatiCatalogo++;
      }

      return {
        stato,
        valido: true,
        utilizzabileSimulazione: true,
        indicativo: false,
        riutilizzato: true,

        posizioneIndicativa,

        precisione:
          dettaglio.precisione ?? null,

        numeroCivicoMancante:
          posizioneIndicativa &&
          dettaglio.numeroCivicoMancante === true,

        numeroCivicoNonRiconosciuto:
          posizioneIndicativa &&
          dettaglio.numeroCivicoNonRiconosciuto === true,

        // NCC_GEO_VINCOLI_V2902E2D1
        tipiVeicoloAmmessi:
          verifica.puntoOperativoId != null
            ? (
                verifica.tipiVeicoloAmmessi === null
                  ? null
                  : Array.isArray(
                      verifica.tipiVeicoloAmmessi
                    )
                    ? [...verifica.tipiVeicoloAmmessi]
                    : []
              )
            : null,

        originale: indirizzo,

        lat: row[ruolo + '_lat'],
        lon: row[ruolo + '_lon'],

        fonte: row[ruolo + '_fonte_geo'],
        geoScadeIl: row[ruolo + '_geo_scade_il'] ?? null,

        placeId:
          row[ruolo + '_place_id'] ?? null,

        puntoOperativoId:
          verifica.puntoOperativoId ??
          row[ruolo + '_punto_operativo_id'] ??
          null
      };
    }

    if (verifica.bloccoCatalogo === true) {
      stats.blocchiCatalogo++;

      if (stato === 'VALIDATO_MANUALE') {
        stats.manualiDaRiconfermare++;
      }

      return {
        stato: verifica.statoEffettivo,
        valido: false,
        utilizzabileSimulazione: false,
        indicativo: false,
        tipiVeicoloAmmessi: [],
        motivo: verifica.motivoCatalogo ??
          verifica.statoEffettivo
      };
    }

    // Una validazione manuale non deve essere
    // sostituita automaticamente dal resolver.

    if (stato === 'VALIDATO_MANUALE') {
      stats.manualiDaRiconfermare++;

      return {
        stato: 'MANUALE_DA_RICONFERMARE',
        valido: false,
        utilizzabileSimulazione: false,
        indicativo: false,
        motivo: verifica.statoEffettivo
      };
    }

    if (stato === 'VALIDATO_AUTO') {
      if (verifica.statoEffettivo === 'SCADUTO') {
        stats.automaticiScaduti++;
      } else {
        stats.automaticiNonUtilizzabili++;
      }
    }

    if (stato === 'VALIDATO_CATALOGO') {
      stats.catalogoDaRivalutare++;
    }

    // La cache riguarda esclusivamente le nuove
    // elaborazioni, non le coordinate persistite.

    const chiave = JSON.stringify([operatore, indirizzo, ruolo]);

    // NCC_GEO_CACHE_SICURA_V2902D3C
    // Avvio del resolver sotto il controllo
    // del guard. Cache dei soli esiti completati.

    guard.verifica();


    // NCC_V294_CF_RIUSO_CONCORRENTE
    while (true) {
      guard.verifica();
      if (cache.has(chiave)) {
        const risultato = cache.get(chiave);
        if (risultato?.valido === true && risultato.stato === 'VALIDATO_AUTO' && risultato.fonte !== 'OPENSTREETMAP_TERMINAL') {
          const verificaCache = await verificaRiusoCacheNcc(db, indirizzo, risultato, { guard });
          guard.verifica();
          if (cache.get(chiave) !== risultato) continue;
          if (verificaCache.valido === true) {
            stats.cacheHit++;
            return { ...risultato, territorioCondiviso: verificaCache.territorio };
          }
          cache.delete(chiave);
        } else {
          stats.cacheHit++;
          return risultato;
        }
      }
      if (inCorso.has(chiave)) {
        await guard.attendi(() => inCorso.get(chiave));
        continue;
      }
      stats.nuoveElaborazioni++;
      const promessa = guard.attendi(() => geografia.validaPunto(indirizzo, ruolo)).then(r => {
        guard.verifica();
        const esito = assegnaScadenzaGeograficaNcc(r);
        // NCC_V294_A65_ESITI_CATALOGO_NON_MEMORIZZATI
        if (esito?.stato !== 'VALIDATO_CATALOGO') cache.set(chiave, esito);
        return esito;
      });
      inCorso.set(chiave, promessa);
      try {
        return await promessa;
      } finally {
        if (inCorso.get(chiave) === promessa) inCorso.delete(chiave);
      }
    }
  }

  return {
    valida,

    diagnostica() {
      return {
        ...stats,

        riutilizzatiTotali:
          stats.riutilizzatiAuto +
          stats.riutilizzatiManuali +
          stats.riutilizzatiCatalogo,

        indirizziElaborati: cache.size,
        indirizziCatalogoControllati:
          cacheCatalogo.size
      };
    }
  };
}
