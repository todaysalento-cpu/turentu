
import { publishManualEventImage } from '../../services/eventi/event-image-manual.service.js';
import express from 'express';
import { pool } from '../../db/db.js';

import {
  listMissingEventImages,
  groupMissingEventImages
} from '../../services/eventi/event-image-discovery.service.js';

import {
  approveEventImage,
  publishEventImage
} from '../../services/eventi/event-image-publication.service.js';

import {
  downloadCandidateImage
} from '../../services/eventi/event-image-download.service.js';

const router = express.Router();

function handle(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      console.error('[EVENT IMAGES]', error.message);

      res.status(500).json({
        success: false,
        error: 'Operazione non riuscita'
      });
    }
  };
}

function validId(value) {
  const id = Number(value);

  return Number.isSafeInteger(id) && id > 0
    ? id
    : null;
}

// ======================================================
// STATISTICHE
// ======================================================

router.get('/stats', handle(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM public.eventi_senza_copertina)::int
        AS senza_copertina,

      (SELECT COUNT(*) FROM public.event_image_candidates
        WHERE stato = 'pending')::int AS pending,

      (SELECT COUNT(*) FROM public.event_image_candidates
        WHERE stato = 'approved')::int AS approved,

      (SELECT COUNT(*) FROM public.event_image_candidates
        WHERE stato = 'published')::int AS published,

      (SELECT COUNT(*) FROM public.event_image_candidates
        WHERE stato = 'rejected')::int AS rejected,

      (SELECT COUNT(*) FROM public.event_image_assets)::int
        AS assets,

      (SELECT COALESCE(SUM(bytes),0)
        FROM public.event_image_assets) AS bytes_totali
  `);

  res.json({
    success: true,
    stats: rows[0]
  });
}));

// ======================================================
// EVENTI SENZA COPERTINA
// ======================================================

router.get('/missing', handle(async (req, res) => {
  const events = await listMissingEventImages();

  res.json({
    success: true,
    totale: events.length,
    eventi: events
  });
}));

// ======================================================
// RAGGRUPPAMENTO PER SPETTACOLO
// ======================================================

router.get('/groups', handle(async (req, res) => {
  const groups = await groupMissingEventImages();

  res.json({
    success: true,
    totale: groups.length,
    gruppi: groups
  });
}));

// ======================================================
// IMMAGINI CANDIDATE
// ======================================================

router.get('/candidates', handle(async (req, res) => {
  const stato = req.query.stato || null;

  const allowed = [
    'pending',
    'approved',
    'rejected',
    'published',
    'error'
  ];

  if (stato && !allowed.includes(stato)) {
    return res.status(400).json({
      success: false,
      error: 'Stato non valido'
    });
  }

  const { rows } = await pool.query(`
    SELECT
      c.*,
      e.titolo AS evento_titolo,
      e.citta,
      e.categoria,
      e.data_inizio,
      e.luogo_nome,
      e.immagine_url AS copertina_attuale,
      s.nome AS fonte_nome,
      s.download_abilitato,
      a.immagine_url AS asset_url
    FROM public.event_image_candidates c
    JOIN public.eventi e
      ON e.id = c.evento_id
    LEFT JOIN public.event_image_sources s
      ON s.id = c.source_id
    LEFT JOIN public.event_image_assets a
      ON a.id = c.asset_id
    WHERE ($1::text IS NULL OR c.stato = $1)
    ORDER BY c.created_at DESC
    LIMIT 500
  `, [stato]);

  res.json({
    success: true,
    candidate: rows
  });
}));

// ======================================================
// ELENCO FONTI
// ======================================================

router.get('/sources', handle(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT *
    FROM public.event_image_sources
    ORDER BY nome
  `);

  res.json({
    success: true,
    fonti: rows
  });
}));

// ======================================================
// CONFIGURAZIONE FONTI
// ======================================================

function dominioPubblico(valore) {
  if (typeof valore !== 'string') return null;

  const dominio = valore.trim().toLowerCase();

  const etichetta = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  const regola = new RegExp('^(?:' + etichetta + '\\.)+[a-z]{2,63}$');

  return dominio.length <= 150 &&
    regola.test(dominio) &&
    ! /\.(?:local|localhost|test|internal|invalid|onion)$/i.test(dominio)
      ? dominio
      : null;
}

// ------------------------------------------------------
// CREAZIONE SINGOLA FONTE
// Nessun permesso viene concesso automaticamente.
// ------------------------------------------------------

router.post('/sources', handle(async (req, res) => {
  const dominio = dominioPubblico(req.body?.dominio);

  if (!dominio) {
    return res.status(400).json({
      success: false,
      error: 'Inserisci un dominio pubblico, ad esempio www.teatro.it'
    });
  }

  await pool.query(`
    INSERT INTO public.event_image_sources (
      nome,
      dominio,
      discovery_abilitata,
      estrazione_eventi_abilitata,
      estrazione_immagini_abilitata,
      download_abilitato,
      pubblicazione_automatica
    )
    VALUES ($1, $1, FALSE, FALSE, FALSE, FALSE, FALSE)
    ON CONFLICT (dominio) DO NOTHING
  `, [dominio]);

  return res.json({
    success: true,
    dominio
  });
}));

// ------------------------------------------------------
// ABILITAZIONE ESPLICITA LOTTO FONTI IMMAGINI
// L'operazione abilita la ricerca immagini, non gli eventi.
// ------------------------------------------------------

router.post('/sources/abilita-lotto', handle(async (req, res) => {
  const {
    domini,
    condizioni_utilizzo,
    abilita_download,
    licenza,
    diritti_verificati
  } = req.body ?? {};

  const condizioni = typeof condizioni_utilizzo === 'string'
    ? condizioni_utilizzo.trim()
    : '';

  const licenzaConfermata = typeof licenza === 'string'
    ? licenza.trim()
    : '';

  if (
    !Array.isArray(domini) ||
    !domini.length ||
    domini.length > 50 ||
    !condizioni ||
    condizioni.length > 2000 ||
    typeof abilita_download !== 'boolean' ||
    (
      abilita_download &&
      (
        diritti_verificati !== true ||
        !licenzaConfermata ||
        licenzaConfermata.length > 200
      )
    )
  ) {
    return res.status(400).json({
      success: false,
      error: 'Controlla domini, condizioni d’uso e licenza.'
    });
  }

  const selezione = [...new Set(domini.map(dominioPubblico))];

  if (selezione.includes(null)) {
    return res.status(400).json({
      success: false,
      error: 'Selezione contenente un dominio non valido.'
    });
  }

  const { rows } = await pool.query(`
    INSERT INTO public.event_image_sources AS fonte
      (
        nome,
        dominio,
        discovery_abilitata,
        estrazione_eventi_abilitata,
        estrazione_immagini_abilitata,
        download_abilitato,
        pubblicazione_automatica,
        condizioni_utilizzo,
        licenza,
        verificato_il
      )
    SELECT
      dominio,
      dominio,
      FALSE,
      FALSE,
      TRUE,
      $3,
      FALSE,
      $2,
      CASE WHEN $3 THEN $4 ELSE NULL END,
      CASE WHEN $3 THEN NOW() ELSE NULL END
    FROM unnest($1::text[]) AS nuovi(dominio)
    ORDER BY dominio

    ON CONFLICT (dominio) DO UPDATE SET
      estrazione_immagini_abilitata = TRUE,
      download_abilitato =
        fonte.download_abilitato OR EXCLUDED.download_abilitato,
      condizioni_utilizzo =
        COALESCE(
          NULLIF(TRIM(fonte.condizioni_utilizzo), ''),
          EXCLUDED.condizioni_utilizzo
        ),
      licenza =
        COALESCE(
          NULLIF(TRIM(fonte.licenza), ''),
          EXCLUDED.licenza
        ),
      verificato_il =
        COALESCE(fonte.verificato_il, EXCLUDED.verificato_il)

    WHERE
      (
        NULLIF(TRIM(fonte.condizioni_utilizzo), '') IS NULL
        OR TRIM(fonte.condizioni_utilizzo) = EXCLUDED.condizioni_utilizzo
      )
      AND (
        NOT EXCLUDED.download_abilitato
        OR NULLIF(TRIM(fonte.licenza), '') IS NULL
        OR TRIM(fonte.licenza) = EXCLUDED.licenza
      )

    RETURNING
      dominio,
      discovery_abilitata,
      estrazione_eventi_abilitata,
      estrazione_immagini_abilitata,
      download_abilitato
  `, [
    selezione,
    condizioni,
    abilita_download,
    licenzaConfermata
  ]);

  const abilitate = new Set(rows.map(fonte => fonte.dominio));

  return res.json({
    success: true,
    abilitate: rows,
    da_verificare: selezione.filter(
      dominio => !abilitate.has(dominio)
    )
  });
}));

// ------------------------------------------------------
// MODIFICA PERMESSI E DIRITTI DELLA FONTE
// ------------------------------------------------------

router.patch('/sources/:id', handle(async (req, res) => {
  const id = validId(req.params.id);

  if (!id) {
    return res.status(400).json({
      success: false,
      error: 'ID fonte non valido'
    });
  }

  const {
    download_abilitato,
    pubblicazione_automatica,
    condizioni_utilizzo,
    licenza,
    diritti_verificati
  } = req.body || {};

  // Compatibilità temporanea con il vecchio Admin.
  const estrazione_immagini_abilitata =
    req.body?.estrazione_immagini_abilitata ??
    req.body?.ricerca_abilitata;

  const discovery_abilitata = req.body?.discovery_abilitata;
  const estrazione_eventi_abilitata = req.body?.estrazione_eventi_abilitata;

  if (
    (discovery_abilitata != null && typeof discovery_abilitata !== 'boolean') ||
    (estrazione_eventi_abilitata != null && typeof estrazione_eventi_abilitata !== 'boolean')
  ) {
    return res.status(400).json({
      success: false,
      error: 'Permessi fonte non validi'
    });
  }

  if (
    typeof estrazione_immagini_abilitata !== 'boolean' ||
    typeof download_abilitato !== 'boolean' ||
    typeof pubblicazione_automatica !== 'boolean'
  ) {
    return res.status(400).json({
      success: false,
      error: 'Configurazione non valida'
    });
  }

  if (
    condizioni_utilizzo != null &&
    typeof condizioni_utilizzo !== 'string'
  ) {
    return res.status(400).json({
      success: false,
      error: 'Condizioni di utilizzo non valide'
    });
  }

  if (
    licenza != null &&
    typeof licenza !== 'string'
  ) {
    return res.status(400).json({
      success: false,
      error: 'Licenza non valida'
    });
  }

  if (
    diritti_verificati != null &&
    typeof diritti_verificati !== 'boolean'
  ) {
    return res.status(400).json({
      success: false,
      error: 'Verifica diritti non valida'
    });
  }

  if (
    estrazione_immagini_abilitata &&
    !condizioni_utilizzo?.trim()
  ) {
    return res.status(400).json({
      success: false,
      error: 'Condizioni di utilizzo obbligatorie'
    });
  }

  if (
    diritti_verificati === true &&
    !licenza?.trim()
  ) {
    return res.status(400).json({
      success: false,
      error: 'Licenza obbligatoria per verificare i diritti'
    });
  }

  if (
    download_abilitato &&
    (
      diritti_verificati !== true ||
      !licenza?.trim()
    )
  ) {
    return res.status(400).json({
      success: false,
      error: 'Licenza e verifica dei diritti obbligatorie'
    });
  }

  if (pubblicazione_automatica && (!download_abilitato || !diritti_verificati ||
      !licenza?.trim() || !condizioni_utilizzo?.trim() || [licenza,condizioni_utilizzo].some(v=>/^([das]{5,}|ds)$/i.test(v.trim())) ||
      req.body.conferma_pubblicazione!==true)) {
    return res.status(400).json({success:false,error:'Verifica licenza, condizioni e consenso alla pubblicazione automatica'});
  }

  const { rows } = await pool.query(`
    UPDATE public.event_image_sources
    SET
      discovery_abilitata = COALESCE($8::boolean, discovery_abilitata),
      estrazione_eventi_abilitata = COALESCE($9::boolean, estrazione_eventi_abilitata),
      estrazione_immagini_abilitata = $2,
      download_abilitato = $3,
      pubblicazione_automatica = $4,
      condizioni_utilizzo = $5,
      licenza = $6,
      verificato_il = CASE
        WHEN $7::boolean THEN NOW()
        ELSE NULL
      END
    WHERE id = $1
    RETURNING *
  `, [
    id,
    estrazione_immagini_abilitata,
    download_abilitato,
    pubblicazione_automatica,
    condizioni_utilizzo?.trim() || null,
    licenza?.trim() || null,
    diritti_verificati === true,
    discovery_abilitata ?? null,
    estrazione_eventi_abilitata ?? null
  ]);

  if (!rows.length) {
    return res.status(404).json({
      success: false,
      error: 'Fonte non trovata'
    });
  }

  res.json({
    success: true,
    fonte: rows[0]
  });
}));

// ======================================================
// APPROVAZIONE CANDIDATA
// ======================================================

router.post('/:id/approve', handle(async (req, res) => {
  const id = validId(req.params.id);

  const {
    licenza,
    attribuzione,
    diritti_verificati
  } = req.body || {};

  if (
    !id ||
    diritti_verificati !== true ||
    typeof licenza !== 'string' ||
    !licenza.trim()
  ) {
    return res.status(400).json({
      success: false,
      error: 'Conferma dei diritti e licenza obbligatorie'
    });
  }

  if (
    attribuzione != null &&
    typeof attribuzione !== 'string'
  ) {
    return res.status(400).json({
      success: false,
      error: 'Attribuzione non valida'
    });
  }

  const candidate = await approveEventImage(id, {
    licenza: licenza.trim(),
    attribuzione: attribuzione?.trim() || null
  });

  res.json({
    success: true,
    candidate
  });
}));

// ======================================================
// RIFIUTO CANDIDATA
// ======================================================

router.post('/:id/reject', handle(async (req, res) => {
  const id = validId(req.params.id);

  if (!id) {
    return res.status(400).json({
      success: false,
      error: 'ID non valido'
    });
  }

  const { rows } = await pool.query(`
    UPDATE public.event_image_candidates
    SET
      stato = 'rejected',
      reviewed_at = NOW()
    WHERE id = $1
      AND stato IN ('pending', 'approved')
    RETURNING *
  `, [id]);

  if (!rows.length) {
    return res.status(409).json({
      success: false,
      error: 'Candidata non rifiutabile'
    });
  }

  res.json({
    success: true,
    candidate: rows[0]
  });
}));

// ======================================================
// DOWNLOAD E PUBBLICAZIONE
// ======================================================

router.post('/:id/publish', handle(async (req, res) => {
  const id = validId(req.params.id);

  if (!id) {
    return res.status(400).json({
      success: false,
      error: 'ID non valido'
    });
  }

  // Blocco temporaneo fino al completamento
  // dei controlli di sicurezza del download.

  if (
    process.env.EVENT_IMAGE_REMOTE_PUBLISH_ENABLED
      !== 'true'
  ) {
    return res.status(403).json({
      success: false,
      error: 'Pubblicazione remota disabilitata'
    });
  }

  const buffer = await downloadCandidateImage(id);

  const result = await publishEventImage(
    id,
    buffer
  );

  res.json({
    success: true,
    result
  });
}));

// ======================================================
// CARICAMENTO MANUALE
// ======================================================

router.post('/manual', async (req, res) => {
  try {
    const result = await publishManualEventImage(req.body || {});

    res.json({
      success: true,
      result
    });
  } catch (error) {
    console.error('[EVENT IMAGE MANUAL]', error.message);

    const status = [400, 404, 409, 413].includes(error.status)
      ? error.status
      : 500;

    res.status(status).json({
      success: false,
      error: status === 500
        ? 'Caricamento immagine non riuscito'
        : error.message
    });
  }
});

// ======================================================
// CONFIGURAZIONE COVER QUALITY ENGINE
// ======================================================

router.patch('/sources/:id/quality', handle(async (req, res) => {
  if (
    process.env.EVENT_COVER_QUALITY_ENABLED
      !== 'true'
  ) {
    return res.status(403).json({
      success: false,
      error: 'Cover Quality Engine disabilitato'
    });
  }

  const id = validId(req.params.id);

  const {
    analisi_qualita_abilitata,
    analisi_ai_abilitata,
    autorizzazione_verificata
  } = req.body ?? {};

  if (
    !id ||
    typeof analisi_qualita_abilitata !== 'boolean' ||
    typeof analisi_ai_abilitata !== 'boolean'
  ) {
    return res.status(400).json({
      success: false,
      error: 'Configurazione non valida'
    });
  }

  if (
    analisi_ai_abilitata &&
    !analisi_qualita_abilitata
  ) {
    return res.status(400).json({
      success: false,
      error: 'Abilitare prima l analisi tecnica'
    });
  }

  if (
    analisi_qualita_abilitata &&
    autorizzazione_verificata !== true
  ) {
    return res.status(400).json({
      success: false,
      error: 'Confermare le autorizzazioni della fonte'
    });
  }

  const { rows } = await pool.query(`
    UPDATE public.event_image_sources
    SET
      analisi_qualita_abilitata = $2,
      analisi_ai_abilitata = $3
    WHERE id = $1
      AND (
        $2 = FALSE
        OR (
          download_abilitato = TRUE
          AND verificato_il IS NOT NULL
          AND NULLIF(TRIM(licenza),'') IS NOT NULL
          AND NULLIF(TRIM(condizioni_utilizzo),'')
              IS NOT NULL
        )
      )
    RETURNING *
  `, [
    id,
    analisi_qualita_abilitata,
    analisi_ai_abilitata
  ]);

  if (!rows.length) {
    return res.status(409).json({
      success: false,
      error: 'Fonte inesistente o autorizzazioni mancanti'
    });
  }

  return res.json({
    success: true,
    fonte: rows[0]
  });
}));

export default router;
