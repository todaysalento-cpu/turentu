// EVENT_VISIBILITY_FILTER_V1
import {
  COVER_QUALITY_VERSION
} from '../services/eventi/event-cover-quality.service.js';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { pool } from '../db/db.js';
import { authMiddleware } from '../middleware/auth.js';
import { getIO } from '../socket.js';
import { notifyUser } from '../services/notifications/notification.service.js';
import { v2 as cloudinary } from 'cloudinary';
import { generaCopertinaPartita } from '../services/eventi/copertina-partita.service.js';

const router = express.Router();

// Configurazione Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || 'tuo_cloud_name',
  api_key: process.env.CLOUDINARY_API_KEY || 'tua_api_key',
  api_secret: process.env.CLOUDINARY_API_SECRET || 'tuo_api_secret',
});

// ==========================================
// 1. API: Cerca Eventi (PUBBLICA - Non richiede auth)
// ==========================================
router.get('/search', async (req, res) => {
  const paginata = req.query.limit !== undefined || req.query.offset !== undefined;
  const parsePagina = (valore, predefinito) => valore === undefined ? predefinito :
    typeof valore === 'string' && /^\d+$/.test(valore) ? Number(valore) : NaN;
  const limite = parsePagina(req.query.limit, 50);
  const offset = parsePagina(req.query.offset, 0);
  if (!Number.isSafeInteger(limite) || limite < 1 || limite > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 50000) {
    return res.status(400).json({ success: false, error: 'Paginazione eventi non valida' });
  }
  const client = await pool.connect();
  try {
    const {
      categoria,
      quando,
      nome,
      lat,
      lng,
      radius = 50
    } = req.query;

    console.log("📥 [API /events/search] Parametri ricevuti:", {
      categoria,
      quando,
      nome,
      lat,
      lng,
      radius
    });

    const queryParams = [];
    let paramIndex = 1;

    const hasGeo = lat && lng && !isNaN(parseFloat(lat)) && !isNaN(parseFloat(lng));
    let query = '';

    if (hasGeo) {
      const parsedLat = parseFloat(lat);
      const parsedLng = parseFloat(lng);
      const parsedRadius = parseFloat(radius);

      queryParams.push(parsedLat, parsedLng);
      const latParamIdx = paramIndex++;
      const lngParamIdx = paramIndex++;

      query = `
        SELECT * FROM (
          SELECT
            id, titolo, categoria, categoria_originale, categoria_normalizzata, sottocategoria_normalizzata, descrizione, data_inizio, data_fine,
            luogo_nome, indirizzo, citta, lat, lng, creato_da, created_at, immagine_url,
            (
              6371 * acos(
                cos(radians($${latParamIdx})) * cos(radians(lat)) *
                cos(radians(lng) - radians($${lngParamIdx})) +
                sin(radians($${latParamIdx})) * sin(radians(lat))
              )
            ) AS distanza_km
          FROM public.eventi
          WHERE stato = 'approvato' AND lat IS NOT NULL AND lng IS NOT NULL AND NULLIF(BTRIM(luogo_nome), '') IS NOT NULL AND lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180 AND NOT (lat = 0 AND lng = 0)
        ) sub
        WHERE distanza_km <= $${paramIndex}
      `;
      queryParams.push(parsedRadius);
      paramIndex++;

    } else {
      query = `
        SELECT
          id, titolo, categoria, categoria_originale, categoria_normalizzata, sottocategoria_normalizzata, descrizione, data_inizio, data_fine,
          luogo_nome, indirizzo, citta, lat, lng, creato_da, created_at, immagine_url,
          0 AS distanza_km
        FROM public.eventi
        WHERE stato = 'approvato' AND NULLIF(BTRIM(luogo_nome), '') IS NOT NULL AND lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180 AND NOT (lat = 0 AND lng = 0)
      `;
    }

    query += ` AND COALESCE(data_fine, data_inizio) > NOW()`;

    if (nome && typeof nome === 'string' && nome.trim() !== '') {
      query += ` AND (titolo ILIKE $${paramIndex} OR descrizione ILIKE $${paramIndex})`;
      queryParams.push(`%${nome.trim()}%`);
      paramIndex++;
    }

    if (quando && quando !== 'any' && quando !== 'Tutti') {
      if (quando === 'today') {
        query += ` AND data_inizio::date = CURRENT_DATE`;
      } else if (quando === 'tomorrow') {
        query += ` AND data_inizio::date = CURRENT_DATE + INTERVAL '1 day'`;
      } else if (quando === 'weekend') {
        query += ` AND data_inizio >= date_trunc('week', CURRENT_DATE) + INTERVAL '5 days'
                   AND data_inizio < date_trunc('week', CURRENT_DATE) + INTERVAL '7 days' + INTERVAL '1 day'`;
      }
    }


    if (typeof req.query.citta === 'string' && req.query.citta.trim()) {
      query += ` AND LOWER(TRIM(citta)) = LOWER(TRIM($${paramIndex++}))`;
      queryParams.push(req.query.citta.trim());
    }
    const facetsEnabled = req.query.facets === '1';
    const facetQuery = query;
    const facetParams = [...queryParams];
    if (categoria && categoria !== 'all' && categoria !== 'Tutti') {
      query += ` AND (LOWER(TRIM(categoria_normalizzata)) = LOWER(TRIM($${paramIndex})) OR LOWER(TRIM(sottocategoria_normalizzata)) = LOWER(TRIM($${paramIndex})) OR (categoria_normalizzata IS NULL AND LOWER(TRIM(categoria)) = LOWER(TRIM($${paramIndex}))))`;
      queryParams.push(typeof categoria === 'string' && categoria.trim().toLowerCase() === 'la scena dei ragazzi' ? 'Teatro ragazzi' : categoria);
      paramIndex++;
    }

    const totalQuery = query;
    const totalParams = [...queryParams];
const rankingEnabled =
  process.env.EVENT_COVER_QUALITY_RANKING_ENABLED === 'true';

const requestedOrder = req.query.ordine;
const diverseHome = requestedOrder === "home" || requestedOrder === "in_evidenza";

if (diverseHome) query += " AND NULLIF(TRIM(immagine_url), '') IS NOT NULL AND POSITION('images.unsplash.com/photo-1492684223066-81342ee5ff30' IN immagine_url)=0";
const countQuery = diverseHome ? query : totalQuery;


if (rankingEnabled) {
  const hasTextSearch =
    typeof nome === 'string' && nome.trim() !== '';

  const qualityWeight =
    requestedOrder === 'data'
      ? 0
      : requestedOrder === 'qualita'
        ? 1
        : hasTextSearch
          ? 0.10
          : requestedOrder === 'vicinanza' && hasGeo
            ? 0.25
            : requestedOrder === 'in_evidenza'
              ? 0.70
              : requestedOrder === 'home'
                ? 0.60
                : requestedOrder === 'categoria'
                  ? 0.50
                  : 0.30;

  const versionIndex = paramIndex++;
  queryParams.push(COVER_QUALITY_VERSION);

  const weightIndex = paramIndex++;
  queryParams.push(qualityWeight);

  query = `
    WITH filtered_events AS (
      ${query}
    ),
    visual_events AS (
      SELECT
        e.*,

        q.quality_score
          AS cover_quality_score,

        q.technical_score
          AS cover_technical_score,

        q.aesthetic_score
          AS cover_aesthetic_score,

        q.relevance_score
          AS cover_relevance_score,

        COALESCE(q.coverage, 0)
          AS cover_quality_coverage,

        COALESCE(q.quality_status, 'pending')
          AS cover_quality_status,

        CASE
          WHEN q.quality_metrics->>'scoringVersion'
                 = q.quality_version
           AND q.quality_metrics->>'visualCoverage'
                 = '100'
           AND jsonb_typeof(
                 q.quality_metrics->'visualScore'
               ) = 'number'
          THEN
            CASE
              WHEN (
                q.quality_metrics->>'visualScore'
              )::numeric BETWEEN 0 AND 100
              THEN (
                q.quality_metrics->>'visualScore'
              )::numeric
              ELSE NULL
            END
          ELSE NULL
        END AS cover_visual_score,

        CASE
          WHEN jsonb_typeof(
            q.quality_metrics->'visualCoverage'
          ) = 'number'
          THEN
            CASE
              WHEN (
                q.quality_metrics->>'visualCoverage'
              )::numeric BETWEEN 0 AND 100
              THEN (
                q.quality_metrics->>'visualCoverage'
              )::numeric
              ELSE 0
            END
          ELSE 0
        END AS cover_visual_coverage,

        CASE
          WHEN jsonb_typeof(
            (
    CASE
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailClarityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailClarityScore'
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailReadabilityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailReadabilityScore'
        ELSE NULL
    END
)
          ) = 'number'
          THEN
            CASE
              WHEN (
                ((
    CASE
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailClarityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailClarityScore'
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailReadabilityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailReadabilityScore'
        ELSE NULL
    END
) #>> '{}')
              )::numeric BETWEEN 0 AND 100
              THEN (
                ((
    CASE
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailClarityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailClarityScore'
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailReadabilityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailReadabilityScore'
        ELSE NULL
    END
) #>> '{}')
              )::numeric
              ELSE NULL
            END
          ELSE NULL
        END AS cover_thumbnail_score,

        q.quality_version AS cover_quality_version,

        q.quality_metrics->>'visualSource'
          AS cover_visual_source,

        q.quality_metrics->>'visualClassification'
          AS cover_visual_classification,

        CASE
          WHEN jsonb_typeof(
            q.quality_metrics->'localVisualScore'
          ) = 'number'
          THEN (
            q.quality_metrics->>'localVisualScore'
          )::numeric
          ELSE NULL
        END AS cover_local_visual_score,

        CASE
          WHEN e.data_inizio <= NOW()
            THEN 100

          ELSE GREATEST(
            0,
            100 - (
              EXTRACT(
                EPOCH FROM (e.data_inizio - NOW())
              ) / 86400.0
            ) * 3
          )
        END AS temporal_score

      FROM filtered_events e

      LEFT JOIN LATERAL (
  SELECT r.*
  FROM public.event_cover_quality_results r
  WHERE r.evento_id = e.id
    AND r.immagine_url = e.immagine_url
    AND r.quality_version IN ($${versionIndex}, '3.0.0')
  ORDER BY CASE WHEN r.quality_metrics->>'scoringVersion' = r.quality_version AND r.quality_metrics->>'visualCoverage' = '100' AND CASE WHEN jsonb_typeof(r.quality_metrics->'visualScore') = 'number' THEN (r.quality_metrics->>'visualScore')::numeric BETWEEN 0 AND 100 ELSE FALSE END THEN 0 ELSE 1 END,
    CASE WHEN r.quality_version = $${versionIndex} THEN 0 ELSE 1 END,
    r.analyzed_at DESC
  LIMIT 1
) q ON TRUE
    ),

    scored_events AS (
      SELECT
        v.*,

        CASE

          WHEN NULLIF(TRIM(v.immagine_url), '') IS NULL
            THEN 50

          WHEN v.cover_relevance_score < 40
            THEN 0

          WHEN v.cover_relevance_score < 70
            THEN LEAST(
              49,
              COALESCE(v.cover_visual_score, 50)
            )

          WHEN v.cover_visual_score IS NULL
            THEN 50

          WHEN v.cover_relevance_score IS NULL
            THEN v.cover_visual_score

          WHEN v.cover_relevance_score < 85
            THEN ROUND(
              v.cover_visual_score * 0.85
            )

          ELSE v.cover_visual_score

        END AS effective_cover_score

      FROM visual_events v
    )

    SELECT *,
      ROUND((
        effective_cover_score * $${weightIndex}::numeric
        +
        temporal_score * (1 - $${weightIndex}::numeric)
      )::numeric, 2) AS event_ranking_score

    FROM scored_events
  `;

  if (diverseHome) {
    query = `
      SELECT ranked.*,
        ROW_NUMBER() OVER (
          PARTITION BY COALESCE(NULLIF(TRIM(categoria_normalizzata), ''), 'Altro')
          ORDER BY event_ranking_score DESC, data_inizio ASC, id ASC
        ) AS category_position
      FROM (${query}) ranked
      ORDER BY
        CASE WHEN COALESCE(NULLIF(TRIM(categoria_normalizzata), ''), 'Altro') = 'Altro' THEN 1 ELSE 0 END,
        category_position ASC,
        event_ranking_score DESC,
        data_inizio ASC,
        id ASC
    `;
  } else if (requestedOrder === 'data') {
    query += `
      ORDER BY data_inizio ASC, id ASC
    `;
  } else if (requestedOrder === 'vicinanza' && hasGeo) {
    query += `
      ORDER BY distanza_km ASC,
               event_ranking_score DESC,
               id ASC
    `;
  } else if (requestedOrder === 'qualita') {
    query += `
      ORDER BY effective_cover_score DESC,
               data_inizio ASC,
               id ASC
    `;
  } else {
    query += `
      ORDER BY ${hasTextSearch ? '' : "CASE WHEN NULLIF(TRIM(immagine_url), '') IS NULL OR POSITION('images.unsplash.com/photo-1492684223066-81342ee5ff30' IN immagine_url)>0 THEN 1 ELSE 0 END,"}
               event_ranking_score DESC,
               data_inizio ASC,
               id ASC
    `;
  }

} else {
  query += `
    ORDER BY data_inizio ASC, id ASC
  `;
}

query += `
  LIMIT $${paramIndex++}
  OFFSET $${paramIndex};
`;

    queryParams.push(limite + (paginata ? 1 : 0), offset);

    console.log("🛠️ [API /events/search] Query SQL generata:\n", query);
    console.log("📦 [API /events/search] Parametri passati alla query:", queryParams);

    let paginationMeta = {};
    if (facetsEnabled) {
      const { rows: totals } = await client.query(`SELECT COUNT(*)::int AS total FROM (${countQuery}) AS counted`, totalParams);
      const { rows: facets } = await client.query(`
        SELECT COALESCE(NULLIF(TRIM(categoria_normalizzata), ''), NULLIF(TRIM(categoria), ''), 'Altro') AS categoria,
               NULLIF(TRIM(sottocategoria_normalizzata), '') AS sottocategoria,
               COUNT(*)::int AS count
        FROM (${facetQuery}) AS filtered
        GROUP BY 1, 2`, facetParams);
      const category_counts = Object.create(null);
      const subcategory_counts = Object.create(null);
      for (const f of facets) {
        category_counts[f.categoria] = (category_counts[f.categoria] || 0) + f.count;
        if (f.sottocategoria) {
          const group = subcategory_counts[f.categoria] ||= Object.create(null);
          group[f.sottocategoria] = f.count;
        }
      }
      const total = totals[0].total;
      paginationMeta = { total, limit: limite, offset, page: Math.floor(offset / limite) + 1,
        total_pages: Math.ceil(total / limite), category_counts, subcategory_counts,
        catalog_total: facets.reduce((sum, f) => sum + f.count, 0) };
    }
    const { rows } = await client.query(query, queryParams);

    console.log(`✅ [API /events/search] Risultati trovati dal DB: ${rows.length}`);

    return res.status(200).json({
      success: true,
      count: Math.min(rows.length, limite),
      ...paginationMeta,
      data: rows.slice(0, limite),
      ...(paginata && { next_offset: rows.length > limite ? offset + limite : null }),
    });

  } catch (err) {
    console.error('❌ [API /events/search] Errore critico:', err);
    return res.status(500).json({
      success: false,
      error: err.message
    });
  } finally {
    client.release();
  }
});

// ==========================================
// 2. API: Ottieni i "miei" eventi (PROTETTA)
// ==========================================
router.get('/miei', authMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: "Utente non autenticato" });
    }

    const result = await client.query(
      'SELECT * FROM public.eventi WHERE creato_da = $1 ORDER BY data_inizio DESC',
      [userId]
    );

    return res.status(200).json({ success: true, data: result.rows });
  } catch (err) {
    console.error('❌ [API /events/miei] Errore:', err);
    return res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

// ==========================================
// 3. API: Crea un nuovo evento (PROTETTA + Cloudinary Base64)
// ==========================================
router.post('/', authMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user?.id;
    const {
      titolo, categoria, descrizione, data_inizio, data_fine,
      luogo_nome, indirizzo, citta, lat, lng, immagine
    } = req.body;

    if (!titolo || !categoria || !luogo_nome) {
      return res.status(400).json({ success: false, error: "Campi obbligatori mancanti" });
    }

    let immagineUrl = "https://images.unsplash.com/photo-1492684223066-81342ee5ff30?q=80&w=600&auto=format&fit=crop";

    if (immagine && typeof immagine === 'string' && immagine.startsWith('data:image')) {
      const uploadResponse = await cloudinary.uploader.upload(immagine, {
        folder: "turentu_eventi",
      });
      immagineUrl = uploadResponse.secure_url;
    }

    const query = `
      INSERT INTO public.eventi (
        titolo, categoria, descrizione, data_inizio, data_fine,
        luogo_nome, indirizzo, citta, lat, lng, immagine_url, creato_da
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *;
    `;

    const values = [
      titolo,
      categoria.toLowerCase(),
      descrizione || null,
      data_inizio || new Date(),
      data_fine || null,
      luogo_nome,
      indirizzo || null,
      citta || null,
      lat ? parseFloat(lat) : null,
      lng ? parseFloat(lng) : null,
      immagineUrl,
      userId || null
    ];

    const result = await client.query(query, values);

    return res.status(201).json({
      success: true,
      message: "Evento creato con successo",
      data: result.rows[0]
    });

  } catch (err) {
    console.error('❌ [API POST /events] Errore:', err);
    return res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

// ==========================================
// 4. API: Modifica evento esistente (PROTETTA + Cloudinary Base64)
// ==========================================
router.put('/:id', authMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const {
      titolo, categoria, descrizione, data_inizio, data_fine,
      luogo_nome, indirizzo, citta, lat, lng, immagine
    } = req.body;

    if (!titolo || !categoria || !luogo_nome) {
      return res.status(400).json({ success: false, error: "Campi obbligatori mancanti" });
    }

    const checkEvent = await client.query('SELECT * FROM public.eventi WHERE id = $1', [id]);
    if (checkEvent.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Evento non trovato" });
    }

    let immagineUrl = checkEvent.rows[0].immagine_url;

    if (immagine && typeof immagine === 'string' && immagine.startsWith('data:image')) {
      const uploadResponse = await cloudinary.uploader.upload(immagine, {
        folder: "turentu_eventi",
      });
      immagineUrl = uploadResponse.secure_url;
    }

    const query = `
      UPDATE public.eventi
      SET titolo = $1, categoria = $2, descrizione = $3, data_inizio = $4, data_fine = $5,
          luogo_nome = $6, indirizzo = $7, citta = $8, lat = $9, lng = $10, immagine_url = $11
      WHERE id = $12
      RETURNING *;
    `;

    const values = [
      titolo,
      categoria.toLowerCase(),
      descrizione || null,
      data_inizio || new Date(),
      data_fine || null,
      luogo_nome,
      indirizzo || null,
      citta || null,
      lat ? parseFloat(lat) : null,
      lng ? parseFloat(lng) : null,
      immagineUrl,
      id
    ];

    const result = await client.query(query, values);

    return res.status(200).json({
      success: true,
      message: "Evento aggiornato con successo",
      data: result.rows[0]
    });

  } catch (err) {
    console.error('❌ [API PUT /events/:id] Errore:', err);
    return res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

// ==========================================
// 5. API: Elimina evento (PROTETTA)
// ==========================================
router.delete('/:id', authMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    await client.query('DELETE FROM public.eventi WHERE id = $1', [id]);
    return res.status(200).json({ success: true, message: "Evento eliminato" });
  } catch (err) {
    console.error('❌ [API DELETE /events] Errore:', err);
    return res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

// Consulta direttamente l'evento anche quando non rientra nei risultati della ricerca.
router.get('/:id/fermate', async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) return res.sendStatus(400);
  try {
    const { rows } = await pool.query(`
      SELECT f.id, f.nome, f.indirizzo, f.attiva, f.verificata,
             ST_Y(f.posizione::geometry) AS lat, ST_X(f.posizione::geometry) AS lng
      FROM pixel_fermate f JOIN nodi_territoriali n ON n.id = f.nodo_territoriale_id
      WHERE n.evento_id = $1 AND n.attivo
        AND EXISTS (SELECT 1 FROM public.eventi e WHERE e.id=n.evento_id AND e.stato='approvato')
      ORDER BY f.id
    `, [req.params.id]);
    return res.json({ success: true, data: rows });
  } catch (error) { return next(error); }
});

router.put('/:id/fermate/:fermataId', authMiddleware, async (req, res, next) => {
  if (![req.params.id, req.params.fermataId].every(id => /^[1-9]\d*$/.test(id))) return res.sendStatus(400);
  const { nome, indirizzo, lat, lng, attiva } = req.body ?? {};
  if (typeof nome !== 'string' || !nome.trim() || nome.length > 180 ||
      (indirizzo != null && (typeof indirizzo !== 'string' || indirizzo.length > 250)) ||
      !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 ||
      Math.abs(lng) > 180 || (lat === 0 && lng === 0) || typeof attiva !== 'boolean') {
    return res.status(400).json({ success: false, error: 'Dati fermata non validi' });
  }
  try {
    const { rows } = await pool.query(`
      UPDATE pixel_fermate f SET nome = $3, indirizzo = $4,
        verificata = f.verificata AND ST_Equals(f.posizione::geometry, ST_SetSRID(ST_MakePoint($5, $6), 4326)),
        posizione = ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography, attiva = $7
      FROM nodi_territoriali n JOIN eventi e ON e.id = n.evento_id
      WHERE e.id = $1 AND f.id = $2 AND f.nodo_territoriale_id = n.id AND n.attivo
        AND (e.creato_da = $8 OR $9)
      RETURNING f.id, f.nome, f.indirizzo, f.attiva, f.verificata
    `, [req.params.id, req.params.fermataId, nome.trim(), indirizzo?.trim() || null,
      lng, lat, attiva, req.user.id, req.user.role === 'admin']);
    if (!rows.length) return res.sendStatus(404);
    return res.json({ success: true, data: rows[0] });
  } catch (error) { return next(error); }
});

// Copertine WebP statiche pubbliche, senza elaborazione dinamica.
router.get('/copertine/:filename', (req, res) => {
  const { filename } = req.params;
  if (!/^[a-z0-9][a-z0-9_-]{0,119}\.webp$/.test(filename)) {
    return res.sendStatus(404);
  }
  return res.sendFile(filename, {
    root: fileURLToPath(new URL('../assets/eventi/', import.meta.url)),
    maxAge: '30d',
    headers: {
      'Content-Type': 'image/webp',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

// Copertina PNG pubblica, esclusivamente per gli eventi importati da US Lecce.
router.get('/:id/copertina.png', async (req, res) => {
  const { id } = req.params;
  if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647) {
    return res.status(400).json({ success: false, error: 'ID evento non valido' });
  }

  try {
    const { rows: [evento] } = await pool.query(
      `SELECT e.id, e.titolo, e.descrizione, e.data_inizio
         FROM public.eventi e
         JOIN public.eventi_sorgenti_esterne s ON s.evento_id = e.id
        WHERE e.id = $1 AND s.sorgente = 'us-lecce' AND e.stato='approvato'
        LIMIT 1`,
      [id]
    );
    if (!evento) return res.status(404).json({ success: false, error: 'Copertina non disponibile' });

    const image = await generaCopertinaPartita(evento);
    res.set({
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    });
    return res.send(image);
  } catch (error) {
    console.error('[EVENTI COPERTINA]', error);
    return res.status(500).json({ success: false, error: 'Errore generazione copertina' });
  }
});

/** Public catalog for event pages and sitemaps. Paginate by stable event ID. */
router.get('/sitemap', async (req, res) => {
  const { after = '0' } = req.query;
  if (typeof after !== 'string' || !/^(?:0|[1-9]\d{0,18})$/.test(after)
    || BigInt(after) > 9223372036854775807n) {
    return res.status(400).json({ success: false, error: 'Cursore non valido' });
  }

  const pageSize = 250;
  try {
    const { rows } = await pool.query(`
      SELECT id::text AS id, titolo, citta, luogo_nome, data_inizio, data_fine
      FROM public.eventi
      WHERE id > $1::bigint
        AND stato = 'approvato'
        AND COALESCE(data_fine, data_inizio) > NOW()
        AND data_inizio IS NOT NULL
        AND btrim(titolo) <> '' AND btrim(citta) <> '' AND btrim(luogo_nome) <> ''
        AND lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180 AND NOT (lat = 0 AND lng = 0)
        AND (6371 * acos(LEAST(1, GREATEST(-1,
          cos(radians(40.35)) * cos(radians(lat)) * cos(radians(lng) - radians(18.17))
          + sin(radians(40.35)) * sin(radians(lat))
        )))) <= 75
      ORDER BY id
      LIMIT $2
    `, [after, pageSize + 1]);

    const data = rows.slice(0, pageSize);
    return res.json({
      success: true,
      data,
      nextCursor: rows.length > pageSize ? data[data.length - 1].id : null,
    });
  } catch (error) {
    console.error('[API GET /eventi/sitemap]', error.message);
    return res.status(500).json({ success: false, error: 'Catalogo eventi non disponibile' });
  }
});

router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!/^[1-9]\d{0,18}$/.test(id) || (id.length === 19 && id > "9223372036854775807")) {
    return res.status(400).json({ success: false, error: "ID evento non valido" });
  }

  try {
    const { rows: [evento] } = await pool.query(
      `SELECT id, titolo, categoria, categoria_originale, categoria_normalizzata, sottocategoria_normalizzata, descrizione, data_inizio, data_fine,
              luogo_nome, indirizzo, citta, lat, lng, immagine_url
       FROM public.eventi WHERE id = $1::bigint AND stato='approvato' AND NULLIF(BTRIM(luogo_nome), '') IS NOT NULL AND lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180 AND NOT (lat = 0 AND lng = 0)`,
      [id],
    );
    if (!evento) {
      return res.status(404).json({ success: false, error: "Evento non trovato" });
    }
    return res.json({ success: true, data: evento });
  } catch (error) {
    console.error('[API GET /eventi/:id]', error.message);
    return res.status(500).json({ success: false, error: "Errore server" });
  }
});

export { router as eventiRouter };