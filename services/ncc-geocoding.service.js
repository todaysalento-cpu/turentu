import { googleApiFetch } from './google-api/google-api-guard.service.js';
import { verificaRiusoCacheNcc, assegnaScadenzaGeograficaNcc } from './ncc-sicurezza-riuso.service.js';
import { valutaSicurezzaIndirizzoNcc } from './ncc-sicurezza-indirizzo.service.js';
import { risolviComuneNcc } from './ncc-risoluzione-comune.service.js';
import { risolviAmministrazioneNcc } from './ncc-risoluzione-amministrativa.service.js';
import { verificaCorrispondenzaStradeOsmNcc } from './ncc-verifica-strade-osm.service.js';
import { confrontaCiviciNcc } from './ncc-confronto-civici.service.js';
// NCC_GEO_DISTRIBUTED_V26
// NCC_GEO_INTEGRATION_V25
import { creaGeografiaGuardNcc } from './ncc-geografia-guard.service.js';


import fetch from 'node-fetch';
import { normalizzaNomeStrada } from './territorial-osm-street-search.service.js';
import { espandiIndirizzoStradaleNcc } from './ncc-espansione-strade.service.js';
import { confrontaStradeNcc } from './ncc-confronto-strade.service.js';
import { classificaCandidatiNcc } from './ncc-classificazione-geografica.service.js';

import {
  analizzaIndirizzoNcc
} from './ncc-normalizzazione-indirizzi.service.js';

import {
  verificaComuneNcc,
  verificaLocalitaIstatNcc
} from './ncc-validazione-territoriale.service.js';

import {
  normalizzaLocalita,
  riconosciLocalita
} from './ncc-locality-resolver.service.js';

const aliasStradePerComune = new Map([
  ['lecce', new Map([
    ['piazzetta tancredi', 'piazza tancredi'],
    ['piazzetta santa chiara', 'piazza vittorio emanuele ii']
  ])]
]);

function confrontoNomeStrada(nome, comune) {
  const normalizzato = normalizzaLocalita(nome);
  return aliasStradePerComune.get(normalizzaLocalita(comune))?.get(normalizzato) ?? normalizzato;
}

function estraiStradaCivicoPerComune(analisi, localita) {
  if (analisi.ambiguo || analisi.puntoInteresse) return null;
  const match = analisi.indirizzo.match(/^((?:via|viale|piazza|piazzetta|corso|vico|vicolo|largo|contrada|strada)\s+.+?)[ ,]+(\d+[a-z]?(?:\/[a-z0-9]+)?)(?:\s+(.+))?$/iu);
  if (!match || (match[3] && normalizzaLocalita(match[3]) !== normalizzaLocalita(localita)) ||
      (localita && !match[3])) return null;
  return { via: match[1], civico: match[2] };
}

async function disambiguaComuneNcc(db, analisi, comune, risoluzione) {
  if (!comune) return null;
  const candidati = risoluzione.stato === 'COMUNE_NON_COMPATIBILE' ? risoluzione.candidati ?? [] : [];
  const frazione = candidati.length === 1 ? candidati[0] : null;
  const comuneFrazione = frazione?.comune?.nome;
  const localita = comuneFrazione && normalizzaLocalita(frazione.nome) !== normalizzaLocalita(comuneFrazione)
    ? frazione.nome : null;
  if (!localita && !['NON_TROVATA', 'COMUNE_NON_COMPATIBILE'].includes(risoluzione.stato)) return null;
  const campo = estraiStradaCivicoPerComune(analisi, localita);
  if (!campo) return null;
  const via = normalizzaNomeStrada(campo.via);
  const varianti = [...new Set([via, via.replace(/\bsan (?=[aeiou])/u, 'sant ')])];
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT DISTINCT comune, codice_istat_comune, nome, nome_normalizzato
       FROM public.territorial_osm_strade_attive
       WHERE nome_normalizzato = ANY($1::text[])
         AND (lower(comune) = lower($2) OR (($3::text IS NULL AND lower(comune) LIKE lower($4))
           OR ($3::text IS NOT NULL AND lower(comune) = lower($3))))
       LIMIT 3`,
      [varianti, comune, localita ? comuneFrazione : null, comune + ' %']
    ));
  } catch (error) {
    if (error?.code === '42P01') return null;
    throw error;
  }
  if (rows.length !== 1 || normalizzaLocalita(rows[0].comune) === normalizzaLocalita(comune)) return null;
  const indirizzo = rows[0].nome + ' ' + campo.civico;
  return { comune: rows[0].comune, localita: localita ? frazione : null, indirizzo, civico: campo.civico,
    query: [indirizzo, localita, rows[0].comune, 'Italia'].filter(Boolean).join(', ') };
}

async function verificaNomeStradaleInvertitoNcc(db, comune, richiesto, restituito) {
  if (!comune) return false;
  const originale = normalizzaNomeStrada(richiesto);
  const inverso = normalizzaNomeStrada(restituito);
  const parti = originale.match(/^(via|viale|piazza|piazzetta|piazzale|corso|vico|vicolo|largo) ([a-z]{2,}) ([a-z]{2,})$/);
  if (!parti || originale === inverso || inverso !== [parti[1], parti[3], parti[2]].join(' ')) return false;

  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT DISTINCT codice_istat_comune, nome_normalizzato
       FROM public.territorial_osm_strade_attive
       WHERE lower(comune) = lower($1) AND nome_normalizzato = ANY($2::text[])
       LIMIT 2`,
      [comune, [originale, inverso]]
    ));
  } catch (error) {
    if (error?.code === '42P01') return false;
    throw error;
  }
  return rows.length === 1 && rows[0].nome_normalizzato === originale;
}

export const NCC_GEO_LIMITS = Object.freeze({
  maxGeocoding: 100,
  maxPlaces: 20,
  timeoutMs: 12000
});

function chiave(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function componente(result, tipo) {
  return result.address_components?.find(
    c => c.types?.includes(tipo)
  )?.long_name ?? null;
}

function comuneDaIndirizzo(indirizzo) {
  const parti = indirizzo.split(',')
    .map(p => p.trim())
    .filter(Boolean);

  if (
    parti.length >= 3 &&
    chiave(parti.at(-1)) === 'italia'
  ) {
    return parti.at(-2);
  }

  return null;
}

export function creaGeocodingNcc(
  db,
  {
    apiKey = process.env.GOOGLE_MAPS_API_KEY,
    limits = NCC_GEO_LIMITS,
    fetchImpl = fetch,
    signal = null,
    verificaAttiva = null,
    guard: guardEsterno = null
  } = {}
) {
  const guard = guardEsterno ??
    creaGeografiaGuardNcc({
      signal,
      verificaAttiva,
      limits
    });

  const cache = new Map();

  const stats = {
    geocoding: 0,
    places: 0,
    validati: 0,
    daVerificare: 0,
    fuoriComune: 0,
    nonTrovati: 0,
    erroriApi: 0,
    budgetEsaurito: false,
    richiesteInterrotte: 0
  };

  // NCC_GEO_HTTP_TIMEOUT_V26

  async function richiesta(url, options = {}) {

    guard.verifica();

    const controller = new AbortController();

    const signalHttp = AbortSignal.any([
      controller.signal,
      guard.signal
    ]);

    const timeoutMs = Math.min(
      limits.timeoutMs,
      guard.residuoMs()
    );

    const deadlineHttp =
      performance.now() + timeoutMs;

    let timer;
    let listener;

    function verificaHttp() {

      guard.verifica();

      if (
        performance.now() >= deadlineHttp &&
        !controller.signal.aborted
      ) {
        controller.abort(
          new Error('NCC_GEO_HTTP_TIMEOUT')
        );
      }

      signalHttp.throwIfAborted();
    }

    const annullamento = new Promise(
      (_, reject) => {

        listener = () => reject(
          signalHttp.reason ??
          new Error('NCC_GEO_HTTP_ABORT')
        );

        signalHttp.addEventListener(
          'abort',
          listener,
          { once: true }
        );

        if (signalHttp.aborted) {
          listener();
        }
      }
    );

    timer = setTimeout(() => {

      controller.abort(
        new Error('NCC_GEO_HTTP_TIMEOUT')
      );

    }, timeoutMs);

    try {

      const lavoro = Promise.resolve().then(
        async () => {

          verificaHttp();

          const response = await googleApiFetch('ncc-geocoding', fetchImpl,
            url,
            {
              ...options,
              signal: signalHttp
            }
          );

          verificaHttp();

          if (!response.ok) {
            throw new Error(
              'HTTP_' + response.status
            );
          }

          const data = await response.json();

          verificaHttp();

          return data;
        }
      );

      const data = await Promise.race([
        lavoro,
        annullamento
      ]);

      verificaHttp();

      return data;

    } catch (error) {

      if (guard.signal.aborted) {

        stats.richiesteInterrotte++;

        throw guard.signal.reason;
      }

      guard.verifica();

      throw error;

    } finally {

      clearTimeout(timer);

      signalHttp.removeEventListener(
        'abort',
        listener
      );
    }
  }

  async function geocoding(indirizzo, suRifiuto) {

    guard.verifica();

    if (stats.geocoding >= limits.maxGeocoding) {
      suRifiuto?.('SESSIONE_LOCALE');
      stats.budgetEsaurito = true;
      return null;
    }

    if (!(await guard.autorizza('GEOCODING', suRifiuto))) {
      stats.budgetEsaurito = true;
      return null;
    }

    stats.geocoding++;

    const url = new URL(
      'https://maps.googleapis.com/maps/api/geocode/json'
    );

    url.searchParams.set('address', indirizzo);
    url.searchParams.set('components', 'country:IT');
    url.searchParams.set('language', 'it');
    url.searchParams.set('key', apiKey);

    const data = await richiesta(url.toString());

    if (data.status === 'ZERO_RESULTS') return [];

    if (data.status !== 'OK') {
      throw new Error(`GEOCODING_${data.status}`);
    }

    return data.results ?? [];
  }

  async function places(indirizzo) {

    guard.verifica();

    if (
      stats.places >= limits.maxPlaces ||
      !(await guard.autorizza('PLACES'))
    ) {
      stats.budgetEsaurito = true;
      return null;
    }

    stats.places++;

    const data = await richiesta(
      'https://places.googleapis.com/v1/places:searchText',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': [
            'places.id',
            'places.displayName',
            'places.formattedAddress',
            'places.location'
          ].join(',')
        },
        body: JSON.stringify({
          textQuery: indirizzo,
          languageCode: 'it',
          regionCode: 'IT',
          maxResultCount: 3
        })
      }
    );

    return data.places ?? [];
  }

  async function valutaGeocoding(
    result,
    comuneAtteso,
    indirizzo,
    localitaGid = null,
    analisiOriginale = null,
    codiceIstatAtteso = null
  ) {
    const lat = result.geometry?.location?.lat;
    const lon = result.geometry?.location?.lng;

    let territorio = await guard.attendi(
      () => verificaComuneNcc(db, {
        lat,
        lon,
        comuneAtteso
      })
    );

    guard.verifica();

    // NCC_GEOCODING_ISTAT_V294A3
    if (codiceIstatAtteso && territorio.valido && String(territorio.comuneRilevato?.codiceIstat) !== String(codiceIstatAtteso)) {
      territorio = { ...territorio, valido: false, stato: 'CODICE_ISTAT_NON_COMPATIBILE' };
    }

    const localitaTerritoriale = localitaGid
      ? await guard.attendi(
          () => verificaLocalitaIstatNcc(db, {
            gid: localitaGid,
            lat,
            lon
          })
        )
      : null;

    guard.verifica();

    const precisione = result.geometry?.location_type;

    const civico = componente(result, 'street_number');
    const strada = componente(result, 'route');
    const paese = componente(result, 'country');

    const analisiStrada = typeof indirizzo === 'string' ? analizzaIndirizzoNcc(indirizzo) : indirizzo;
    const civicoRichiesto = analisiStrada.civico;
    const stradaRichiesta = civicoRichiesto
      ? analisiStrada.indirizzo.slice(0, -civicoRichiesto.length).replace(/[\s,]+$/, '')
      : analisiStrada.indirizzo;

    const civicoCoerente = Boolean(
      civicoRichiesto &&
      civico &&
      confrontaCiviciNcc(civicoRichiesto, civico)
    );

    // NCC_GEOCODING_OSM_V293C3C3
    const originaleStrada = analisiOriginale?.civico
    ? analisiOriginale.indirizzo.slice(0, -analisiOriginale.civico.length).trim().replace(/,$/, '')
    : analisiOriginale?.indirizzo ?? stradaRichiesta;
    const confrontoStrada = confrontaStradeNcc(originaleStrada, strada);
    const nomeEsatto = Boolean(strada && (
      chiave(originaleStrada) === chiave(strada) ||
      confrontoNomeStrada(originaleStrada, comuneAtteso) === confrontoNomeStrada(strada, comuneAtteso) ||
      ['NOME_NORMALIZZATO', 'SPAZI_EQUIVALENTI'].includes(confrontoStrada.motivo)
    ));
    const verificaOsm = !nomeEsatto && strada && comuneAtteso && territorio.valido
      ? await guard.attendi(() => verificaCorrispondenzaStradeOsmNcc(db, originaleStrada, strada, comuneAtteso, { verificaAlias: true, codiceIstatComune: territorio.comuneRilevato?.codiceIstat }))
      : null;
    guard.verifica();
    const osmTerritorialmenteCoerente = verificaOsm?.valido === true &&
      Boolean(territorio.comuneRilevato?.codiceIstat) &&
      verificaOsm.richiesto?.codiceIstatComune === territorio.comuneRilevato.codiceIstat &&
      verificaOsm.restituito?.codiceIstatComune === territorio.comuneRilevato.codiceIstat;
    const nomeStradaCoerente = nomeEsatto || osmTerritorialmenteCoerente;

    const nomeInvertito = !nomeStradaCoerente && territorio.valido &&
      (!localitaGid || localitaTerritoriale?.valido === true) &&
      result.partial_match !== true && precisione === 'ROOFTOP' &&
      chiave(paese) === 'italia' && civicoCoerente &&
      await guard.attendi(() => verificaNomeStradaleInvertitoNcc(db, comuneAtteso, originaleStrada, strada));
    const stradaCoerente = nomeStradaCoerente || Boolean(nomeInvertito);

    const affidabile =
      territorio.valido &&
      (!localitaGid || localitaTerritoriale?.valido === true) &&
      result.partial_match !== true &&
      precisione === 'ROOFTOP' &&
      chiave(paese) === 'italia' &&
      civicoCoerente &&
      stradaCoerente;

    return {
      fonte: 'GOOGLE_GEOCODING',
      placeId: result.place_id ?? null,
      indirizzo: result.formatted_address ?? null,
      lat,
      lon,
      precisione,
      civico,
      strada,
      civicoCoerente,
      stradaCoerente,
      stradaCompatibile: confrontoStrada.compatibile,
      motivoConfrontoStrada: verificaOsm?.valido ? 'NOME_CONFERMATO_OSM' : nomeInvertito ? 'NOME_INVERTITO_CONFERMATO_OSM' : confrontoStrada.motivo,
      verificaOsm,
      partialMatch: result.partial_match === true,
      territorio,
      localitaTerritoriale,
      affidabile,
      puntoStradale: Boolean(comuneAtteso && territorio.valido &&
        (!localitaGid || localitaTerritoriale?.valido === true) &&
        chiave(paese) === 'italia' && stradaCoerente &&
        result.types?.includes('route') && ['GEOMETRIC_CENTER', 'APPROXIMATE'].includes(precisione))
    };
  }

  async function valutaPlaces(
    result,
    comuneAtteso,
    localitaGid = null,
    codiceIstatAtteso = null
  ) {
    const lat = result.location?.latitude;
    const lon = result.location?.longitude;

    let territorio = await guard.attendi(
      () => verificaComuneNcc(db, {
        lat,
        lon,
        comuneAtteso
      })
    );

    guard.verifica();

    // NCC_GEOCODING_PLACES_ISTAT_V294A31
    if (codiceIstatAtteso && territorio.valido && String(territorio.comuneRilevato?.codiceIstat) !== String(codiceIstatAtteso)) {
      territorio = { ...territorio, valido: false, stato: 'CODICE_ISTAT_NON_COMPATIBILE' };
    }

    const localitaTerritoriale = localitaGid
      ? await guard.attendi(
          () => verificaLocalitaIstatNcc(db, {
            gid: localitaGid,
            lat,
            lon
          })
        )
      : null;

    guard.verifica();

    return {
      fonte: 'GOOGLE_PLACES',
      placeId: result.id ?? null,
      nome: result.displayName?.text ?? null,
      indirizzo: result.formattedAddress ?? null,
      lat,
      lon,
      territorio,
      localitaTerritoriale,

      // I risultati Places richiedono conferma.
      affidabile: false
    };
  }

  async function elabora(
    originale,
    comuneEsplicito
  ) {
    guard.verifica();

    const analisi = analizzaIndirizzoNcc(originale);
    const normalizzato = analisi.normalizzato;

    // NCC_GEOCODING_AMMINISTRATIVO_V294A1
    // NCC_GEOCODING_SICUREZZA_V294A441
    let amministrazione;
    try {
      amministrazione = await guard.attendi(() => risolviAmministrazioneNcc(db, originale));
    } catch (error) {
      guard.verifica();
      stats.erroriApi++;
      return { originale, normalizzato, analisi, valido: false, stato: 'ERRORE_API', motivo: 'CATALOGO_AMMINISTRATIVO_NON_DISPONIBILE', candidati: [] };
    }
    guard.verifica();

    // NCC_GEOCODING_CONFLITTI_V294A21
    if (['COMUNI_IN_CONFLITTO', 'LOCALITA_IN_CONFLITTO'].includes(amministrazione.stato)) {
      stats.daVerificare++;
      return { originale, normalizzato, analisi, amministrazione, valido: false, stato: 'AMBIGUO', motivo: amministrazione.stato, candidati: [] };
    }

    // NCC_GEOCODING_COMUNE_ESPLICITO_V294A442
    if (comuneEsplicito && amministrazione.valido === true) {
      let esplicito;
      try {
        esplicito = await guard.attendi(() => risolviComuneNcc(db, comuneEsplicito));
        guard.verifica();
      } catch (error) {
        guard.verifica();
        stats.erroriApi++;
        return { originale, normalizzato, analisi, amministrazione, valido: false, stato: 'ERRORE_API', motivo: 'CATALOGO_AMMINISTRATIVO_NON_DISPONIBILE', candidati: [] };
      }
      if (!esplicito.valido || String(esplicito.codiceIstatComune) !== String(amministrazione.codiceIstatComune)) {
        stats.daVerificare++;
        return { originale, normalizzato, analisi, amministrazione, comuneEsplicito, valido: false, stato: 'AMBIGUO', motivo: esplicito.valido ? 'COMUNE_ESPLICITO_IN_CONFLITTO' : 'COMUNE_ESPLICITO_NON_VERIFICABILE', candidati: [] };
      }
    }

    // NCC_GEOCODING_QUERY_V294A22
    const usaAmministrazione = amministrazione.valido === true && !amministrazione.componenti?.tipoIndirizzo && Boolean(amministrazione.indirizzoBase && amministrazione.comune && amministrazione.codiceIstatComune) && (!amministrazione.localita || Boolean(amministrazione.localita.gid));
    const comuneInput =
      comuneEsplicito ??
      analisi.comune ??
      comuneDaIndirizzo(normalizzato);

    const risoluzioneLocalita = await guard.attendi(
      () => riconosciLocalita(
        db,
        originale,
        { comune: comuneInput }
      )
    );

    guard.verifica();

    const frazioni = !comuneEsplicito && comuneInput && risoluzioneLocalita.stato === 'COMUNE_NON_COMPATIBILE'
      ? (risoluzioneLocalita.candidati ?? []).filter(candidato => candidato.comune?.nome &&
        normalizzaLocalita(candidato.nome) === normalizzaLocalita(comuneInput))
      : [];
    const frazione = frazioni.length === 1 ? frazioni[0] : null;
    const recuperoComune = !comuneEsplicito && !frazione
      ? await guard.attendi(() => disambiguaComuneNcc(db, analisi, comuneInput, risoluzioneLocalita))
      : null;
    const comuneAtteso = usaAmministrazione ? amministrazione.comune : (recuperoComune?.comune ?? frazione?.comune.nome ?? comuneInput);
    const localitaRiconosciuta = usaAmministrazione ? amministrazione.localita : (recuperoComune?.localita ?? frazione ?? risoluzioneLocalita.localita);
    const richiedePerimetroLocalita = localitaRiconosciuta?.nome &&
      normalizzaLocalita(localitaRiconosciuta.nome) !== normalizzaLocalita(comuneAtteso);
    const localitaGid = richiedePerimetroLocalita ? localitaRiconosciuta.gid ?? null : null;

    const localitaAmbigua =
      risoluzioneLocalita.stato === 'AMBIGUA' || frazioni.length > 1;

    const base = {
      originale,
      normalizzato,
      comuneAtteso,
      analisi,
      risoluzioneLocalita,
      amministrazione,
      valido: false
    };

    if (!apiKey) {
      stats.erroriApi++;

      return {
        ...base,
        stato: 'ERRORE_API',
        motivo: 'API_KEY_MANCANTE'
      };
    }

    try {
      let motivoBudget;
      // NCC_GEOCODING_ESPANSIONE_V294A33
      const analisiAmministrativa = usaAmministrazione ? { ...analisi, indirizzo: amministrazione.indirizzoBase, civico: amministrazione.civico, normalizzato: [amministrazione.indirizzoBase, amministrazione.localita?.nome, amministrazione.comune, amministrazione.provincia?.sigla, 'Italia'].filter(Boolean).join(', ') } : null;
      const espansioneAmministrativa = usaAmministrazione && !localitaAmbigua && !analisi.ambiguo && (!analisi.puntoInteresse || analisi.puntoInteresse === analisi.indirizzo) ? await guard.attendi(() => espandiIndirizzoStradaleNcc(db, analisiAmministrativa, amministrazione.comune, amministrazione.localita?.nome ?? null)) : null;
      guard.verifica();
      const indirizzoRicerca = usaAmministrazione ? { ...analisiAmministrativa, ...espansioneAmministrativa, query: [espansioneAmministrativa?.indirizzo ?? amministrazione.indirizzoBase, amministrazione.localita?.nome, amministrazione.comune, amministrazione.provincia?.sigla, 'Italia'].filter(Boolean).join(', ') } : recuperoComune ?? (!localitaAmbigua && !analisi.ambiguo &&
        (!analisi.puntoInteresse || analisi.puntoInteresse === analisi.indirizzo)
        ? await guard.attendi(() => espandiIndirizzoStradaleNcc(db, analisi, comuneAtteso, comuneInput))
        : { ...analisi, query: normalizzato });
      const { query } = indirizzoRicerca;
      const risultati = await geocoding(query, motivo => { motivoBudget = motivo; });

      guard.verifica();

      if (risultati === null) {
        return {
          ...base,
          stato: 'DA_ELABORARE',
          motivo: ['OPERATORE', 'GLOBALE', 'SIMULAZIONE', 'SESSIONE_LOCALE'].includes(motivoBudget)
            ? 'BUDGET_GEOCODING_' + motivoBudget
            : 'BUDGET_GEOCODING'
        };
      }

      const candidati = await Promise.all(
        risultati.slice(0, 5).map(
          r => valutaGeocoding(
            r,
            comuneAtteso,
            indirizzoRicerca,
            localitaGid,
            usaAmministrazione ? { ...analisi, indirizzo: amministrazione.indirizzoBase, civico: amministrazione.civico } : analisi,
            usaAmministrazione ? amministrazione.codiceIstatComune : null
          )
        )
      );

      // Una normalizzazione che modifica il significato
      // dell'indirizzo non deve essere approvata da sola.
      guard.verifica();

      // NCC_GEOCODING_SICUREZZA_CONDIVISA_V294A635
      const { contieneAmbiguita, analisiSicurezza, strutturaDaConfermare } = valutaSicurezzaIndirizzoNcc({ originale, analisi, amministrazione, usaAmministrazione });
      const verificaStrada = {
        query,
        espansioneOsm: query !== normalizzato,
        localitaGid,
        localitaRiconosciuta: localitaRiconosciuta?.nome ?? null,
        totaleRisultati: risultati.length,
        candidati: candidati.map(candidato => ({
          via: candidato.strada,
          civico: candidato.civico,
          precisione: candidato.precisione,
          stradaCoerente: candidato.stradaCoerente,
          civicoCoerente: candidato.civicoCoerente,
          confronto: candidato.motivoConfrontoStrada,
          territorio: candidato.territorio?.stato,
          localita: candidato.localitaTerritoriale?.stato,
          localitaIstat: candidato.localitaTerritoriale?.localita ?? null,
          parziale: candidato.partialMatch
        }))
      };

      if (
        risultati.length === 1 &&
        candidati[0]?.affidabile &&
        !contieneAmbiguita && !strutturaDaConfermare &&
        !localitaAmbigua &&
        (!analisi.puntoInteresse || indirizzoRicerca.tipoStradaRecuperato ||
          (analisi.civico && analisi.puntoInteresse !== analisi.indirizzo))
      ) {
        stats.validati++;

        return {
          ...base,
          valido: true,
          stato: 'VALIDATO_AUTO',
          punto: candidati[0]
        };
      }

      const candidatoStrada = candidati[0];
      if (risultati.length === 1 && candidatoStrada?.puntoStradale &&
        !contieneAmbiguita && !strutturaDaConfermare && !localitaAmbigua &&
        (!analisi.puntoInteresse || (analisi.riferimentoStradaleSeparato && !analisi.civico))) {
        stats.validati++;
        return {
          ...base, valido: true, stato: 'VALIDATO_AUTO',
          motivo: analisi.civico ? 'CIVICO_NON_RICONOSCIUTO' : 'CIVICO_MANCANTE',
          punto: { ...candidatoStrada, precisione: 'STRADA', posizioneIndicativa: true }
        };
      }

      const nomeUfficiale = confrontoNomeStrada(analisi.indirizzo, comuneAtteso);
      if (!analisi.civico && !analisi.puntoInteresse && !contieneAmbiguita && !strutturaDaConfermare && !localitaAmbigua &&
        nomeUfficiale !== normalizzaLocalita(analisi.indirizzo) &&
        risultati.length === 1 && risultati[0].types?.includes('point_of_interest') &&
        !risultati[0].types.includes('route') && candidati[0]?.territorio?.valido &&
        !candidati[0].partialMatch) {
        const queryUfficiale = [nomeUfficiale, comuneAtteso, 'Italia'].join(', ');
        const risultatiUfficiali = await geocoding(queryUfficiale);
        guard.verifica();
        if (risultatiUfficiali?.length === 1 && risultatiUfficiali[0].types?.includes('route')) {
          const punto = await valutaGeocoding(risultatiUfficiali[0], comuneAtteso,
            { indirizzo: nomeUfficiale, civico: null }, localitaGid, null, usaAmministrazione ? amministrazione.codiceIstatComune : null);
          if (punto.puntoStradale && !punto.partialMatch) {
            stats.validati++;
            return {
              ...base, valido: true, stato: 'VALIDATO_AUTO', motivo: 'CIVICO_MANCANTE',
              punto: { ...punto, precisione: 'STRADA', posizioneIndicativa: true }
            };
          }
        }
      }

      // Fallback Places: ricerca candidati alternativi.
      guard.verifica();

      const alternativi = await places(
        analisi.puntoInteresse && candidati.length > 0 &&
          candidati.every(candidato => candidato.territorio?.stato === 'FUORI_COMUNE')
          ? [analisi.puntoInteresse, analisi.indirizzo, comuneAtteso, 'Italia'].filter(Boolean).join(', ')
          : analisi.queryPlaces || normalizzato
      );

      guard.verifica();

      if (alternativi) {
        const valutati = await Promise.all(
          alternativi.map(
            r => valutaPlaces(r, comuneAtteso, localitaGid, usaAmministrazione ? amministrazione.codiceIstatComune : null)
          )
        );

        guard.verifica();

        candidati.push(...valutati);
      }

      for (const alternativa of analisi.alternative.slice(1,3)) {

        guard.verifica();
        const query = [alternativa, comuneAtteso, 'Italia'].filter(Boolean).join(', ');
        const altri = await geocoding(query);
        if (altri) {
          for (const r of altri.slice(0,3)) {
            candidati.push(await valutaGeocoding(
              r,
              comuneAtteso,
              query,
              localitaGid,
              null,
              usaAmministrazione ? amministrazione.codiceIstatComune : null
            ));
          }
        }
      }

      guard.verifica();

      const perIdentita = new Map();

      for (const candidato of candidati) {
        const id = candidato.placeId ?? JSON.stringify([candidato.lat, candidato.lon]);
        const precedente = perIdentita.get(id);

        if (!precedente) {
          perIdentita.set(id, candidato);
          continue;
        }

        const geo = precedente.fonte === 'GOOGLE_GEOCODING'
          ? precedente
          : candidato.fonte === 'GOOGLE_GEOCODING'
            ? candidato
            : null;

        const poi = precedente.fonte === 'GOOGLE_PLACES'
          ? precedente
          : candidato.fonte === 'GOOGLE_PLACES'
            ? candidato
            : null;

        if (geo && poi) {
          perIdentita.set(id, {
            ...geo,
            nome: poi.nome ?? geo.nome,
            fonti: ['GOOGLE_GEOCODING', 'GOOGLE_PLACES']
          });
        }
      }

      const unici = [...perIdentita.values()];

      if (!unici.length) {
        if (stats.budgetEsaurito) {
          return {
            ...base,
            stato: 'DA_ELABORARE',
            motivo: 'BUDGET_PLACES'
          };
        }

        stats.nonTrovati++;

        return {
          ...base,
          stato: 'NON_TROVATO',
          motivo: 'NESSUN_INDIRIZZO_TROVATO',
          candidati: []
        };
      }

      if (
        unici.every(
          c => ['FUORI_COMUNE', 'CODICE_ISTAT_NON_COMPATIBILE'].includes(c.territorio.stato)
        )
      ) {
        stats.fuoriComune++;

        return {
          ...base,
          stato: 'FUORI_COMUNE',
          ...classificaCandidatiNcc(unici, analisiSicurezza),
          verificaStrada,
          motivo: 'COORDINATE_FUORI_DAL_COMUNE_ATTESO'
        };
      }

      const classificazione = classificaCandidatiNcc(unici, analisiSicurezza);
      stats.daVerificare++;

      return {
        ...base,
        stato: classificazione.candidati.length > 1 || contieneAmbiguita
          ? 'AMBIGUO'
          : 'DA_VERIFICARE',
        ...classificazione,
        verificaStrada,
        ...(localitaAmbigua && { motivo: 'LOCALITA_AMBIGUA' })
      };

    } catch (error) {

      guard.verifica();

      stats.erroriApi++;

      return {
        ...base,
        stato: 'ERRORE_API'
      };
    }
  }

  async function validaPunto(
    indirizzo,
    comuneAtteso = null
  ) {

    guard.verifica();
    if (
      typeof indirizzo !== 'string' ||
      !indirizzo.trim()
    ) {
      return Promise.resolve({
        valido: false,
        stato: 'NON_TROVATO'
      });
    }

    const id = JSON.stringify([
      indirizzo.trim(),
      comuneAtteso
    ]);

    // NCC_V294_CF_GOOGLE_CACHE
    while (true) {
      guard.verifica();
      const promessa = cache.get(id);
      if (!promessa) {
        const nuova = elabora(indirizzo, comuneAtteso).then(r => assegnaScadenzaGeograficaNcc(r));
        cache.set(id, nuova);
        try {
          return await guard.attendi(() => nuova);
        } catch (error) {
          if (cache.get(id) === nuova) cache.delete(id);
          throw error;
        }
      }
      const precedente = await guard.attendi(() => promessa);
      guard.verifica();
      if (cache.get(id) !== promessa) continue;
      if (precedente?.valido === true && precedente.stato === 'VALIDATO_AUTO') {
        const verifica = await verificaRiusoCacheNcc(db, indirizzo, { ...precedente, comuneAtteso: comuneAtteso ?? precedente.comuneAtteso }, { guard });
        guard.verifica();
        if (cache.get(id) !== promessa) continue;
        if (verifica.valido !== true) {
          cache.delete(id);
          continue;
        }
      }
      return precedente;
    }
  }

  return {
    validaPunto,
    guard,
    diagnostica: () => ({
      ...stats,
      cache: cache.size,
      guard: guard.diagnostica()
    })
  };
}
