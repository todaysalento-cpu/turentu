
export const REGIONAL_IMAGE_DOMAIN =
  'api-gw.ect.regione.puglia.it';

export const REGIONAL_IMAGE_SOURCE =
  'WeAreinPuglia - Regione Puglia';

export function validaUrlRegionale(value) {
  try {
    const url = new URL(String(value || '').trim());

    if (
      url.protocol !== 'https:' ||
      url.hostname !== REGIONAL_IMAGE_DOMAIN ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    ) return null;

    if (
      !/^\/t\/turismo\.puglia\.local\/vip-api\/1\.0\.0\/immagine\/\d+\/\d+\.webp\/false$/.test(
        url.pathname
      )
    ) return null;

    return url.href;

  } catch {
    return null;
  }
}

export function selezionaImmagineRegionale(raw) {
  for (const campo of [
    'immagine1',
    'immagine2',
    'immagine3',
    'immagine4',
    'immagine5'
  ]) {
    const url = validaUrlRegionale(raw?.[campo]);

    if (url) return { url, campo };
  }

  return null;
}

export async function anteprimaImmaginiRegionali(
  db,
  { eventId = null } = {}
) {
  const { rows } = await db.query(`
    SELECT
      e.id AS evento_id,
      e.titolo,
      e.immagine_url,
      s.riferimento_esterno,
      a.riferimento_esterno AS archivio,
      a.dati_originali
    FROM public.eventi e
    JOIN public.eventi_sorgenti_esterne s
      ON s.evento_id = e.id
    LEFT JOIN public.eventi_archivio_regionale a
      ON a.sorgente = s.sorgente
      AND a.presente_sorgente = TRUE
      AND EXISTS (
        SELECT 1
        FROM unnest(
          string_to_array(
            jsonb_extract_path_text(
              a.dati_originali, 'id_periodo'
            ),
            chr(124)
          )
        ) AS p(valore)
        WHERE trim(p.valore) =
          split_part(s.riferimento_esterno, ':', 2)
      )
    WHERE s.sorgente = 'weareinpuglia'
      AND ($1::bigint IS NULL OR e.id = $1)
    ORDER BY e.id
  `, [eventId]);

  const gruppi = new Map();

  for (const row of rows) {
    if (!gruppi.has(row.evento_id)) {
      gruppi.set(row.evento_id, []);
    }

    gruppi.get(row.evento_id).push(row);
  }

  const esiti = [];

  for (const gruppo of gruppi.values()) {
    const e = gruppo[0];

    const base = {
      evento_id: e.evento_id,
      titolo: e.titolo,
      riferimento_esterno: e.riferimento_esterno,
      archivio: e.archivio
    };

    if (e.immagine_url?.trim()) {
      esiti.push({
        ...base,
        stato: 'COPERTINA_PRESERVATA'
      });
      continue;
    }

    if (gruppo.length !== 1) {
      esiti.push({
        ...base,
        stato: 'ASSOCIAZIONE_AMBIGUA'
      });
      continue;
    }

    if (
      !e.archivio ||
      !/^periodo:\d+(?::\d{4}-\d{2}-\d{2})?$/.test(
        e.riferimento_esterno
      )
    ) {
      esiti.push({
        ...base,
        stato: 'ARCHIVIO_NON_ASSOCIATO'
      });
      continue;
    }

    const immagine =
      selezionaImmagineRegionale(e.dati_originali);

    if (!immagine) {
      esiti.push({
        ...base,
        stato: 'IMMAGINE_NON_DISPONIBILE'
      });
      continue;
    }

    const existing = await db.query(`
      SELECT id, stato
      FROM public.event_image_candidates
      WHERE evento_id = $1
        AND immagine_originale_url = $2
    `, [e.evento_id, immagine.url]);

    esiti.push({
      ...base,
      ...immagine,
      stato: existing.rowCount
        ? 'CANDIDATA_GIA_PRESENTE'
        : 'PRONTA_REGISTRAZIONE',
      candidate_id: existing.rows[0]?.id ?? null
    });
  }

  return esiti;
}

export async function registraImmaginiRegionali(db, opzioni) {
  const esiti = await anteprimaImmaginiRegionali(db, opzioni);

  const pronti = esiti.filter(
    e => e.stato === 'PRONTA_REGISTRAZIONE'
  );

  if (!pronti.length) {
    return { registrate: 0, esiti };
  }

  // Censisce la fonte senza assegnarle autorizzazioni.
  // Una fonte già esistente non viene modificata.
  await db.query(`
    INSERT INTO public.event_image_sources (
      nome,
      dominio,
      discovery_abilitata,
      estrazione_eventi_abilitata,
      estrazione_immagini_abilitata,
      download_abilitato,
      pubblicazione_automatica,
      condizioni_utilizzo
    )
    VALUES (
      $1,
      $2,
      FALSE,
      FALSE,
      FALSE,
      FALSE,
      FALSE,
      $3
    )
    ON CONFLICT (dominio) DO NOTHING
  `, [
    REGIONAL_IMAGE_SOURCE,
    REGIONAL_IMAGE_DOMAIN,
    'Immagini regionali: diritti di riutilizzo da verificare'
  ]);

  // La registrazione è consentita soltanto se la fonte
  // è stata esplicitamente autorizzata per le immagini.
  const source = await db.query(`
    SELECT id
    FROM public.event_image_sources
    WHERE dominio = $1
      AND estrazione_immagini_abilitata IS TRUE
    LIMIT 1
  `, [REGIONAL_IMAGE_DOMAIN]);

  if (!source.rows.length) {
    for (const e of pronti) {
      e.stato = 'FONTE_NON_AUTORIZZATA';
    }

    return {
      registrate: 0,
      esiti
    };
  }

  const sourceId = source.rows[0].id;

  let registrate = 0;

  for (const e of pronti) {
    const result = await db.query(`
      INSERT INTO public.event_image_candidates (
        evento_id,
        source_id,
        titolo_immagine,
        immagine_originale_url,
        confidenza,
        stato,
        diritti_verificati,
        note
      )
      SELECT
        ev.id,
        src.id,
        $3,
        $4,
        100,
        'pending',
        FALSE,
        $5
      FROM public.eventi ev
      JOIN public.event_image_sources src
        ON src.id = $2
        AND src.estrazione_immagini_abilitata IS TRUE
      WHERE ev.id = $1
        AND NULLIF(TRIM(ev.immagine_url), '') IS NULL
      ON CONFLICT (
        evento_id,
        immagine_originale_url
      ) DO NOTHING
      RETURNING id
    `, [
      e.evento_id,
      sourceId,
      e.titolo,
      e.url,
      `WeAreinPuglia | ${e.archivio} | ${e.riferimento_esterno} | ${e.campo}`
    ]);

    registrate += result.rowCount;
  }

  return {
    registrate,
    esiti
  };
}
