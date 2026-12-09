import express from 'express';
import { generateSocialCreative, getSocialCreativeAsset, listSocialTemplates } from '../../services/social/social-creative.service.js';

const router = express.Router();

router.get('/templates', async (_req, res) => {
  try { res.json({ ok: true, templates: await listSocialTemplates() }); }
  catch (error) { console.error('[SOCIAL CREATIVE TEMPLATES]', error); res.status(500).json({ ok: false, error: 'Impossibile leggere i template' }); }
});

router.post('/generate', async (req, res) => {
  try {
    const eventId = Number(req.body?.event_id);
    const format = req.body?.format || 'portrait';
    const templateKey = req.body?.template_key || 'event-general';
    if (!Number.isInteger(eventId) || eventId <= 0) return res.status(400).json({ ok: false, error: 'event_id non valido' });
    const asset = await generateSocialCreative({ eventId, format, templateKey });
    res.status(201).json({ ok: true, asset });
  } catch (error) {
    console.error('[SOCIAL CREATIVE GENERATE]', error);
    res.status(400).json({ ok: false, error: error.message || 'Generazione grafica non riuscita' });
  }
});

router.get('/:id/preview', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: 'ID non valido' });
    const asset = await getSocialCreativeAsset(id);
    if (!asset?.image_url) return res.status(404).json({ ok: false, error: 'Anteprima non trovata' });
    return res.redirect(302, asset.image_url);
  } catch (error) {
    console.error('[SOCIAL CREATIVE PREVIEW]', error);
    if (!res.headersSent) res.status(500).end();
  }
});

export default router;
