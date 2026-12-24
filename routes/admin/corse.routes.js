import express from 'express';
import { pool } from '../../db/db.js';
import { authMiddleware, requireRole } from '../../middleware/auth.js';

import Stripe from 'stripe';
import {createPopbusAdminCancellationRouter} from './popbus-admin-cancellation.routes.js';
import {removeCorsa} from '../../services/search/search.cache.js';
import {deliverNotification} from '../../services/notifications/notification.service.js';
const router = express.Router();
router.use(createPopbusAdminCancellationRouter({
 pool,authenticate:authMiddleware,requireAdmin:requireRole('Admin','admin'),
 newEnabled:()=>process.env.POPBUS_ADMIN_CANCELLATION_ENABLED==='true',
 stripeFactory:()=>{const key=process.env.STRIPE_SECRET_KEY;if(!key||!/^sk_(live|test)_/.test(key))return {stripe:null,live:null};
 return {stripe:new Stripe(key,{timeout:10000,maxNetworkRetries:1}),live:key.startsWith('sk_live_')};},
 removeRide:id=>removeCorsa(Number(id)),deliver:deliverNotification
}));

// Proteggiamo la rotta con authMiddleware e requireRole per Admin/admin
router.get('/', authMiddleware, requireRole('Admin', 'admin'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.*, v.marca, v.modello, v.targa 
      FROM corse c
      JOIN veicolo v ON c.veicolo_id = v.id
      ORDER BY c.start_datetime DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Errore nel recupero corse admin:', err);
    res.status(500).json({ error: 'Errore nel recupero corse' });
  }
});

export default router;