import { Router } from 'express';
import multer from 'multer';
import { pool } from '../db/db.js';
import { uploadFile } from '../helpers/cloudinary.js';
import { authMiddleware } from '../middleware/auth.js';
import { runTransactionWithRetry } from '../services/payments/transaction-retry.service.js';
import { replaceVehicleDocuments } from '../services/production-guard/vehicle-commercial-management.service.js';
import { refreshVehicleCommercialCache } from '../utils/vehicle-commercial-cache.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });

const documentFields = [
  { name: 'licenza_ncc', maxCount: 1 },
  { name: 'assicurazione', maxCount: 1 },
  { name: 'libretto', maxCount: 1 },
];

/* ======================================================
   HELPER: Recupero dati (Include URL e STATO)
====================================================== */
async function getDocumentiData(driver_id, veicolo_id, db=pool) {
  const result = await db.query(
    'SELECT tipo, url, stato FROM documenti_autista WHERE autista_id = $1 AND veicolo_id = $2',
    [driver_id, veicolo_id]
  );
  
  const docs = { 
    libretto: null, 
    assicurazione: null, 
    licenza_ncc: null 
  };
  
  result.rows.forEach(r => { 
    docs[r.tipo] = {
      url: r.url,
      stato: r.stato
    }; 
  });
  
  return docs;
}

/* ======================================================
   UPLOAD DOCUMENTI
====================================================== */
router.post('/', authMiddleware, upload.fields(documentFields), async (req, res) => {
  const driver_id = req.user.id;
  const veicolo_id = Number(req.body.veicolo_id);

  if (!Number.isSafeInteger(veicolo_id) || veicolo_id <= 0 || veicolo_id > 2147483647) return res.status(400).json({ success: false, message: 'veicolo_id mancante' });
  if (!req.files || Object.keys(req.files).length === 0) {
    return res.status(400).json({ success: false, message: 'Nessun file caricato' });
  }

  try {
    // 1. Verifica autorizzazione
    const veicoloRes = await pool.query("SELECT id FROM veicolo WHERE id=$1 AND driver_id=$2 AND stato IS DISTINCT FROM 'eliminato'", [veicolo_id, driver_id]);
    if (veicoloRes.rowCount === 0) return res.status(404).json({ success: false, message: 'Veicolo non trovato' });

    // 2. Upload su Cloudinary
    const fileUrls = {};
    for (const field of documentFields) {
      const file = req.files[field.name]?.[0];
      if (file) {
        const url = await uploadFile(file.buffer, file.originalname);
        if (!url) throw new Error('Upload fallito su Cloudinary');
        fileUrls[field.name] = url;
      }
    }

    if (Object.keys(fileUrls).length === 0) throw new Error('Upload fallito su Cloudinary');

    // Cloudinary is outside the database transaction and not retried.
    const updatedDocs = await runTransactionWithRetry(pool, async db => {
      await replaceVehicleDocuments(db,veicolo_id,driver_id,fileUrls);
      return getDocumentiData(driver_id,veicolo_id,db);
    });
    const cache = await refreshVehicleCommercialCache(veicolo_id);

    return res.json({
      success: true,
      documenti: updatedDocs, cache
    });

  } catch (err) {
    console.error('[DOC_UPLOAD_ERROR]', err.code||err.name);
    return res.status(err.status || (['55P03','40P01','40001'].includes(err.code)?409:500)).json({ success: false, message: 'Errore durante il salvataggio dei documenti', code: err.status?err.code:'DOCUMENT_UPLOAD_FAILED' });
  }
});

/* ======================================================
   GET DOCUMENTI
====================================================== */
router.get('/:veicolo_id', authMiddleware, async (req, res) => {
  try {
    const docs = await getDocumentiData(req.user.id, Number(req.params.veicolo_id));
    return res.json(docs);
  } catch (err) {
    console.error('💥 [GET_DOC_ERROR]:', err);
    return res.status(500).json({ success: false, message: 'Errore recupero documenti' });
  }
});

export default router;