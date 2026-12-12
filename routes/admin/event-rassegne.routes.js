import express from 'express';
import { pool } from '../../db/db.js';

import {
  creaRassegna,
  registraFonteRassegna,
  registraVersioneRassegna,
  upsertAppuntamentoRassegna,
  listaRassegne,
  listaAppuntamentiRassegna
} from '../../services/eventi/event-rassegna.service.js';

const router = express.Router();

const STATI_FONTE_VALIDI = [
  'DA_SCANSIONARE',
  'ATTIVA',
  'NON_ACCESSIBILE',
  'DA_VERIFICARE',
  'ARCHIVIATA'
];

const TIPI_FONTE_VALIDI = [
  'HTML',
  'PDF',
  'IMMAGINE',
  'SOCIAL',
  'ALTRO'
];

function validaBody(body) {
  return body && typeof body === 'object' && !Array.isArray(body);
}

function queryTesto(value) {
  if (value === undefined || value === '') return undefined;
  return String(value).trim();
}

function queryIntero(value, nome) {
  if (value === undefined || value === '') return undefined;

  const numero = Number(value);

  if (!Number.isInteger(numero) || numero < 0) {
    const error = new Error(`Parametro ${nome} non valido`);
    error.code = 'INVALID_INPUT';
    throw error;
  }

  return numero;
}

function statusErrore(error) {
  const code = error?.code;

  if (code === 'INVALID_INPUT' ||
      code === 'INVALID_TERRITORY' ||
      code === 'INVALID_DATE_RANGE' ||
      code === 'INVALID_SOURCE_TYPE' ||
      code === 'INVALID_STATUS' ||
      code === '23514' ||
      code === '23503') {
    return 400;
  }

  if (code === 'UNKNOWN_MUNICIPALITY' ||
      code === 'RASSEGNA_NOT_FOUND' ||
      code === 'SOURCE_NOT_FOUND') {
    return 404;
  }

  if (code === 'RASSEGNA_IDENTITY_CONFLICT' ||
      code === 'SOURCE_RASSEGNA_MISMATCH' ||
      code === 'VERSION_RASSEGNA_MISMATCH' ||
      code === 'PROTECTED_STATUS' ||
      code === '23505') {
    return 409;
  }

  return null;
}

function gestisciErrore(error, req, res, next) {
  const status = statusErrore(error);

  if (!status) return next(error);

  return res.status(status).json({
    success: false,
    error: error.code,
    message: error.message
  });
}

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

// POST /api/admin/event-rassegne
router.post('/', async (req, res, next) => {
  try {
    if (!validaBody(req.body)) {
      const error = new Error('Body JSON non valido');
      error.code = 'INVALID_INPUT';
      throw error;
    }

    const result = await creaRassegna(pool, req.body);

    return res.status(201).json({
      success: true,
      data: result
    });
  } catch (error) {
    return gestisciErrore(error, req, res, next);
  }
});

// GET /api/admin/event-rassegne
router.get('/', async (req, res, next) => {
  try {
    const options = {
      codice_istat_comune: queryTesto(req.query.codice_istat_comune),
      stato: queryTesto(req.query.stato),
      limit: queryIntero(req.query.limit, 'limit'),
      offset: queryIntero(req.query.offset, 'offset')
    };

    const result = await listaRassegne(pool, options);

    return res.json({
      success: true,
      data: result
    });
  } catch (error) {
    return gestisciErrore(error, req, res, next);
  }
});

// GET /api/admin/event-rassegne/fonti
router.get('/fonti', async (req, res, next) => {
  try {
    const rassegnaId = queryIntero(req.query.rassegna_id, 'rassegna_id');
    const stato = queryTesto(req.query.stato);
    const limit = queryIntero(req.query.limit, 'limit') ?? 200;
    const offset = queryIntero(req.query.offset, 'offset') ?? 0;

    if (stato !== undefined && !STATI_FONTE_VALIDI.includes(stato)) {
      const error = new Error(`Stato fonte non valido: ${stato}`);
      error.code = 'INVALID_STATUS';
      throw error;
    }

    const where = [];
    const params = [];

    if (rassegnaId !== undefined) {
      params.push(rassegnaId);
      where.push(`f.rassegna_id = $${params.length}`);
    }

    if (stato !== undefined) {
      params.push(stato);
      where.push(`f.stato = $${params.length}`);
    }

    params.push(limit);
    const limitParam = `$${params.length}`;
    params.push(offset);
    const offsetParam = `$${params.length}`;

    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const { rows } = await pool.query(
      `SELECT f.id,
              f.rassegna_id,
              r.titolo AS rassegna_titolo,
              r.comune,
              f.tipo_fonte,
              f.url,
              f.dominio,
              f.titolo_documento,
              f.stato,
              f.attendibilita,
              f.ultima_scansione_il,
              f.prossimo_controllo_il,
              f.metadata,
              f.created_at,
              f.updated_at
       FROM public.event_rassegna_fonti f
       LEFT JOIN public.event_rassegne r ON r.id = f.rassegna_id
       ${whereClause}
       ORDER BY f.id DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      params
    );

    return res.json({
      success: true,
      data: rows,
      fonti: rows
    });
  } catch (error) {
    return gestisciErrore(error, req, res, next);
  }
});

// PATCH /api/admin/event-rassegne/fonti/:fonteId
router.patch('/fonti/:fonteId', async (req, res, next) => {
  try {
    if (!validaBody(req.body)) {
      const error = new Error('Body JSON non valido');
      error.code = 'INVALID_INPUT';
      throw error;
    }

    const fonteId = queryIntero(req.params.fonteId, 'fonteId');
    if (fonteId === undefined || fonteId < 1) {
      const error = new Error('Parametro fonteId non valido');
      error.code = 'INVALID_INPUT';
      throw error;
    }

    const campi = [];
    const params = [];

    if (req.body.stato !== undefined) {
      const stato = String(req.body.stato).trim();
      if (!STATI_FONTE_VALIDI.includes(stato)) {
        const error = new Error(`Stato fonte non valido: ${stato}`);
        error.code = 'INVALID_STATUS';
        throw error;
      }
      params.push(stato);
      campi.push(`stato = $${params.length}`);
      if (stato === 'ATTIVA') {
        campi.push('prossimo_controllo_il = now()');
      }
    }

    if (req.body.tipo_fonte !== undefined) {
      const tipoFonte = String(req.body.tipo_fonte).trim();
      if (!TIPI_FONTE_VALIDI.includes(tipoFonte)) {
        const error = new Error(`Tipo fonte non valido: ${tipoFonte}`);
        error.code = 'INVALID_SOURCE_TYPE';
        throw error;
      }
      params.push(tipoFonte);
      campi.push(`tipo_fonte = $${params.length}`);
    }

    if (req.body.url !== undefined) {
      const url = String(req.body.url).trim();
      if (!url) {
        const error = new Error('URL fonte non valido');
        error.code = 'INVALID_INPUT';
        throw error;
      }
      params.push(url);
      campi.push(`url = $${params.length}`);
    }

    if (req.body.dominio !== undefined) {
      const dominio = String(req.body.dominio).trim();
      params.push(dominio || null);
      campi.push(`dominio = $${params.length}`);
    }

    if (req.body.titolo_documento !== undefined) {
      const titoloDoc = String(req.body.titolo_documento).trim();
      params.push(titoloDoc || null);
      campi.push(`titolo_documento = $${params.length}`);
    }

    if (req.body.attendibilita !== undefined) {
      const attendibilita = Number(req.body.attendibilita);
      if (!Number.isInteger(attendibilita) || attendibilita < 0 || attendibilita > 100) {
        const error = new Error('Attendibilità deve essere un intero tra 0 e 100');
        error.code = 'INVALID_INPUT';
        throw error;
      }
      params.push(attendibilita);
      campi.push(`attendibilita = $${params.length}`);
    }

    if (req.body.metadata !== undefined) {
      if (!validaBody(req.body.metadata)) {
        const error = new Error('Campo metadata deve essere un oggetto JSON');
        error.code = 'INVALID_INPUT';
        throw error;
      }
      params.push(JSON.stringify(req.body.metadata));
      campi.push(`metadata = $${params.length}::jsonb`);
    }

    if (campi.length === 0) {
      const error = new Error('Nessun campo valido da aggiornare');
      error.code = 'INVALID_INPUT';
      throw error;
    }

    campi.push('updated_at = now()');
    params.push(fonteId);

    const { rows } = await pool.query(
      `UPDATE public.event_rassegna_fonti
       SET ${campi.join(', ')}
       WHERE id = $${params.length}
       RETURNING id, rassegna_id, tipo_fonte, url, dominio, titolo_documento, stato, attendibilita, ultima_scansione_il, prossimo_controllo_il, metadata, created_at, updated_at`,
      params
    );

    if (!rows.length) {
      const error = new Error('Fonte rassegna non trovata');
      error.code = 'SOURCE_NOT_FOUND';
      throw error;
    }

    return res.json({
      success: true,
      data: rows[0],
      fonte: rows[0]
    });
  } catch (error) {
    return gestisciErrore(error, req, res, next);
  }
});

// POST /api/admin/event-rassegne/:id/fonti
router.post('/:id/fonti', async (req, res, next) => {
  try {
    if (!validaBody(req.body)) {
      const error = new Error('Body JSON non valido');
      error.code = 'INVALID_INPUT';
      throw error;
    }

    const result = await registraFonteRassegna(pool, {
      ...req.body,
      rassegna_id: req.params.id
    });

    return res.status(201).json({
      success: true,
      data: result
    });
  } catch (error) {
    return gestisciErrore(error, req, res, next);
  }
});

// POST /api/admin/event-rassegne/:id/versioni
router.post('/:id/versioni', async (req, res, next) => {
  try {
    if (!validaBody(req.body)) {
      const error = new Error('Body JSON non valido');
      error.code = 'INVALID_INPUT';
      throw error;
    }

    const result = await registraVersioneRassegna(pool, {
      ...req.body,
      rassegna_id: req.params.id
    });

    return res.status(201).json({
      success: true,
      data: result
    });
  } catch (error) {
    return gestisciErrore(error, req, res, next);
  }
});

// GET /api/admin/event-rassegne/:id/appuntamenti
router.get('/:id/appuntamenti', async (req, res, next) => {
  try {
    const options = {
      stato: queryTesto(req.query.stato),
      limit: queryIntero(req.query.limit, 'limit'),
      offset: queryIntero(req.query.offset, 'offset')
    };

    const result = await listaAppuntamentiRassegna(
      pool,
      req.params.id,
      options
    );

    return res.json({
      success: true,
      data: result
    });
  } catch (error) {
    return gestisciErrore(error, req, res, next);
  }
});

// POST /api/admin/event-rassegne/:id/appuntamenti
router.post('/:id/appuntamenti', async (req, res, next) => {
  try {
    if (!validaBody(req.body)) {
      const error = new Error('Body JSON non valido');
      error.code = 'INVALID_INPUT';
      throw error;
    }

    const result = await upsertAppuntamentoRassegna(pool, {
      ...req.body,
      rassegna_id: req.params.id
    });

    return res.status(201).json({
      success: true,
      data: result
    });
  } catch (error) {
    return gestisciErrore(error, req, res, next);
  }
});

export default router;