import { pool } from '../../db/db.js';

import {
  listMissingEventImages,
  normalizeEventTitle
} from './event-image-discovery.service.js';

import {
  extractEventLinks,
  extractEventImages
} from './image-discovery/puglia-culture.js';

import {
  createEventImageNetwork
} from './event-image-network.service.js';

const DOMAIN = 'www.pugliaculture.it';

function isAllowedPage(value, prefix) {
  try {
    const url = new URL(value);

    return (
      url.protocol === 'https:' &&
      url.hostname === DOMAIN &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.pathname.startsWith(prefix)
    );
  } catch {
    return false;
  }
}

async function getSource() {
  const { rows } = await pool.query(`
    SELECT *
    FROM public.event_image_sources
    WHERE dominio = $1
  `, [DOMAIN]);

  return rows[0] || null;
}

async function checkPermission() {
  const source = await getSource();

  if (
    !source?.estrazione_immagini_abilitata ||
    !source.condizioni_utilizzo?.trim()
  ) {
    throw new Error('Fonte non autorizzata alla ricerca');
  }

  return source;
}

async function registerCandidate(event, source, image) {
  const result = await pool.query(`
    INSERT INTO public.event_image_candidates (
      evento_id,
      source_id,
      titolo_immagine,
      pagina_url,
      immagine_originale_url,
      confidenza,
      stato,
      diritti_verificati,
      note
    )
    SELECT
      e.id,
      s.id,
      $3,
      $4,
      $5,
      $6,
      'pending',
      false,
      $7
    FROM public.eventi_senza_copertina e
    CROSS JOIN public.event_image_sources s
    WHERE e.id = $1
      AND s.id = $2
      AND s.estrazione_immagini_abilitata = true
    ON CONFLICT (
      evento_id,
      immagine_originale_url
    ) DO NOTHING
  `, [
    event.id,
    source.id,
    image.titolo,
    image.paginaUrl,
    image.immagineUrl,
    80,
    'Ricerca automatica: ' +
      image.metodo +
      '; titolo e stagione corrispondenti; data da verificare'
  ]);

  return result.rowCount;
}

export async function searchEventImages({
  eventIds = null,
  dryRun = true,
  limit = 100,
  logger = console
} = {}) {

  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 200
  ) {
    throw new Error('Limite ricerca non valido');
  }

  if (
    eventIds !== null &&
    (
      !Array.isArray(eventIds) ||
      eventIds.some(id =>
        !Number.isSafeInteger(Number(id)) ||
        Number(id) <= 0
      )
    )
  ) {
    throw new Error('ID eventi non validi');
  }

  const stats = {
    eventi: 0,
    elaborati: 0,
    candidate: 0,
    inserite: 0,
    nonInserite: 0,
    senzaPagina: 0,
    senzaImmagine: 0,
    ambigui: 0,
    bloccati: 0,
    nonSupportati: 0,
    errori: 0
  };

  const results = [];

  const lockClient = await pool.connect();
  let locked = false;

  try {
    const lock = await lockClient.query(`
      SELECT pg_try_advisory_lock(
        274027, 1
      ) AS acquired
    `);

    locked = lock.rows[0].acquired;

    if (!locked) {
      throw new Error('Ricerca immagini gia in corso');
    }

    let events = await listMissingEventImages();

    if (eventIds !== null) {
      const selected = new Set(
        eventIds.map(Number)
      );

      events = events.filter(event =>
        selected.has(Number(event.id))
      );
    }

    events = events.slice(0, limit);

    stats.eventi = events.length;

    const network = createEventImageNetwork();
    const seasonCache = new Map();
    const imageCache = new Map();

    async function readPage(url) {
      await checkPermission();
      return network.readPage(url);
    }

    async function getSeasonLinks(url) {
      if (!seasonCache.has(url)) {
        const html = await readPage(url);

        seasonCache.set(
          url,
          extractEventLinks(html, url)
        );
      }

      return seasonCache.get(url);
    }

    async function getImages(url) {
      if (!imageCache.has(url)) {
        const html = await readPage(url);

        imageCache.set(
          url,
          extractEventImages(html, url)
        );
      }

      return imageCache.get(url);
    }

    for (const event of events) {
      const entry = {
        id: event.id,
        titolo: event.titolo,
        citta: event.citta,
        stato: null,
        paginaUrl: null,
        immagini: []
      };

      results.push(entry);

      if (
        !isAllowedPage(event.source_url, '/rassegna/') &&
        !isAllowedPage(event.source_url, '/evento/')
      ) {
        stats.nonSupportati++;
        entry.stato = 'FONTE_NON_SUPPORTATA';
        continue;
      }

      const source = await getSource();

      if (
        !source?.estrazione_immagini_abilitata ||
        !source.condizioni_utilizzo?.trim()
      ) {
        stats.bloccati++;
        entry.stato = 'FONTE_NON_AUTORIZZATA';
        continue;
      }

      try {
        logger.log(
          'Ricerca:', event.id, event.titolo
        );

        let pageUrl = null;

        if (
          isAllowedPage(
            event.source_url,
            '/evento/'
          )
        ) {
          pageUrl = event.source_url;

        } else {
          const links = await getSeasonLinks(
            event.source_url
          );

          const matches = links.filter(link =>
            normalizeEventTitle(link.titolo) ===
            normalizeEventTitle(event.titolo)
          );

          if (!matches.length) {
            stats.senzaPagina++;
            entry.stato = 'PAGINA_NON_TROVATA';
            continue;
          }

          if (matches.length > 1) {
            stats.ambigui++;
            entry.stato = 'PAGINA_AMBIGUA';
            continue;
          }

          pageUrl = matches[0].paginaUrl;
        }

        entry.paginaUrl = pageUrl;

        if (!isAllowedPage(pageUrl, '/evento/')) {
          throw new Error('Pagina evento non consentita');
        }

        const result = await getImages(pageUrl);

        if (
          normalizeEventTitle(result.titolo) !==
          normalizeEventTitle(event.titolo)
        ) {
          stats.ambigui++;
          entry.stato = 'TITOLO_NON_CORRISPONDENTE';
          continue;
        }

        stats.elaborati++;

        if (!result.immagini.length) {
          stats.senzaImmagine++;
          entry.stato = 'IMMAGINE_NON_TROVATA';
          continue;
        }

        for (const image of result.immagini) {
          stats.candidate++;

          entry.immagini.push({
            url: image.immagineUrl,
            metodo: image.metodo
          });

          if (!dryRun) {
            const currentSource =
              await checkPermission();

            const inserted =
              await registerCandidate(
                event,
                currentSource,
                image
              );

            stats.inserite += inserted;

            if (!inserted) {
              stats.nonInserite++;
            }
          }
        }

        entry.stato = dryRun
          ? 'CANDIDATE_TROVATE_DRY_RUN'
          : 'CANDIDATE_ELABORATE';

      } catch (error) {
        stats.errori++;

        entry.stato = 'ERRORE';
        entry.errore = error.message;

        logger.error(
          'Evento:', event.id, error.message
        );
      }
    }

    return {
      dryRun,
      stats,
      results
    };

  } finally {
    try {
      if (locked) {
        await lockClient.query(`
          SELECT pg_advisory_unlock(274027, 1)
        `);
      }

      lockClient.release();

    } catch (error) {
      lockClient.release(error);
    }
  }
}