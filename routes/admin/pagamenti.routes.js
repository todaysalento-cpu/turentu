import {operationalMode} from '../../services/payments/wallet-extended-mode.service.js';
import {walletOperationalTestEnabled,adminCancelExtendedConfirmed} from '../../services/payments/wallet-extended-operational.service.js';
import {extendedWalletStatus} from '../../services/payments/wallet-checkout-extended.service.js';
import express from 'express';
import { pool } from '../../db/db.js';
import { authMiddleware, requireRole } from '../../middleware/auth.js';
import Stripe from 'stripe';
import { reconcileAdminPayment } from '../../services/payments/admin-reconciliation.service.js';

const router = express.Router();

// GET /admin/pagamenti
router.get('/', authMiddleware, requireRole('Admin', 'admin'), async (req, res) => {
  try {
    // Utilizziamo la relazione corretta: p -> pr -> c
    const { rows: pagamenti } = await pool.query(`
      SELECT 
        pr.corsa_id AS id,
        p.id AS pagamento_id,
        c.created_at,
        COALESCE(u_cliente.nome, 'Cliente Ignoto') AS cliente,
        COALESCE(u_autista.nome, 'Autista Ignoto') AS autista,
        p.importo AS prezzo_totale,
        p.commissione,
        p.guadagno_autista,
        CASE
          WHEN p.stato = 'pagato' THEN 'rilasciato'
          WHEN p.stato = 'rimborsato' THEN 'rimborsato'
          ELSE 'bloccato'
        END AS stato_pagamento
      FROM pagamenti p
      JOIN prenotazioni pr ON p.prenotazione_id = pr.id
      JOIN corse c ON pr.corsa_id = c.id
      LEFT JOIN utente u_cliente ON pr.cliente_id = u_cliente.id
      LEFT JOIN veicolo v ON c.veicolo_id = v.id
      LEFT JOIN utente u_autista ON v.driver_id = u_autista.id
      ORDER BY p.id DESC
      LIMIT 50
    `);

    const totale = pagamenti.reduce((sum, p) => sum + Number(p.prezzo_totale || 0), 0);
    const commissioni = pagamenti.reduce((sum, p) => sum + Number(p.commissione || 0), 0);
    const bloccati = pagamenti
      .filter(p => p.stato_pagamento === 'bloccato')
      .reduce((sum, p) => sum + Number(p.prezzo_totale || 0), 0);

    res.json({ totale, commissioni, bloccati, pagamenti });
  } catch (err) {
    console.error('❌ Pagamenti admin error:', err.message);
    res.status(500).json({ error: 'Errore interno server' });
  }
});

// Separate TEST-only reporting: never mix synthetic credit with live turnover.
router.get('/wallet-extended-test',authMiddleware,requireRole('Admin','admin'),async(req,res)=>{
 if(!walletOperationalTestEnabled())return res.sendStatus(404);
 try{const r=await pool.query("SELECT * FROM public.wallet_extended_contabilita ORDER BY contabilizzato_il DESC,checkout_id,ar_tratta LIMIT 100");return res.json({mode:'TEST',pagamenti:r.rows});}catch(e){return res.status(503).json({error:'Contabilita Wallet TEST da verificare'});}
});
router.post('/wallet-extended-test/:checkoutId/cancel',authMiddleware,requireRole('Admin','admin'),async(req,res)=>{
 if(!walletOperationalTestEnabled())return res.sendStatus(404);
 if(!/^[a-f0-9-]{36}$/i.test(req.params.checkoutId))return res.sendStatus(400);
 try{const row=await pool.query('SELECT w.cliente_id,w.idempotency_key FROM public.wallet_checkout_extended w JOIN public.utente u ON u.id=w.cliente_id WHERE w.id=$1 AND w.operativa AND u.ambiente_operativo=$2',[req.params.checkoutId,'test']);if(row.rowCount!==1)return res.sendStatus(404);
 try{return res.json(await adminCancelExtendedConfirmed(pool,{checkoutId:req.params.checkoutId,adminId:Number(req.user.id),reason:req.body?.reason}));}catch(e){if(e.code!=='WALLET_EXTENDED_NOT_CONFIRMED')throw e;return res.json(await extendedWalletStatus(pool,{userId:Number(row.rows[0].cliente_id),key:row.rows[0].idempotency_key,cancel:true}));}}catch(e){return res.status(e.status??503).json({code:e.code??'WALLET_EXTENDED_ADMIN_RECONCILIATION_REQUIRED'});}
});
// LIVE ledger is kept distinct from Stripe and from synthetic credits.
router.get('/wallet-extended-live',authMiddleware,requireRole('Admin','admin'),async(req,res)=>{
 if(operationalMode()!=='LIVE')return res.sendStatus(404);
 try{const [account,compensation,active]=await Promise.all([pool.query('SELECT * FROM public.wallet_extended_contabilita_live ORDER BY contabilizzato_il DESC,checkout_id,ar_tratta LIMIT 100'),pool.query('SELECT * FROM public.wallet_extended_compensazioni_live ORDER BY created_at DESC LIMIT 100'),pool.query(`SELECT w.id AS checkout_id,w.cliente_id,w.tipo,w.ar,w.importo_cents,w.expires_at,w.created_at,coalesce(jsonb_agg(jsonb_build_object('tratta',l.ar_tratta,'booking_id',l.booking_id,'corsa_id',pr.corsa_id,'stato',c.stato) ORDER BY l.ar_tratta) FILTER(WHERE l.checkout_id IS NOT NULL),'[]'::jsonb) AS tratte FROM public.wallet_checkout_extended w LEFT JOIN public.wallet_extended_legs l ON l.checkout_id=w.id LEFT JOIN public.prenotazioni pr ON pr.id=l.booking_id LEFT JOIN public.corse c ON c.id=pr.corsa_id WHERE w.ambiente_checkout='LIVE' AND w.operativa AND w.stato='riservata' GROUP BY w.id ORDER BY w.created_at DESC LIMIT 100`)]);return res.json({mode:'LIVE',pagamenti:account.rows,compensazioni:compensation.rows,richieste:active.rows});}catch(e){return res.status(503).json({error:'Contabilita Wallet LIVE da verificare'});}
});
router.post('/wallet-extended-live/:checkoutId/cancel',authMiddleware,requireRole('Admin','admin'),async(req,res)=>{
 if(operationalMode()!=='LIVE')return res.sendStatus(404);
 if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(req.params.checkoutId))return res.sendStatus(400);
 try{const row=await pool.query("SELECT cliente_id,idempotency_key FROM public.wallet_checkout_extended WHERE id=$1 AND operativa AND ambiente_checkout='LIVE'",[req.params.checkoutId]);if(row.rowCount!==1)return res.sendStatus(404);
 try{return res.json(await adminCancelExtendedConfirmed(pool,{checkoutId:req.params.checkoutId,adminId:Number(req.user.id),reason:req.body?.reason}));}catch(e){if(e.code!=='WALLET_EXTENDED_NOT_CONFIRMED')throw e;if(typeof req.body?.reason!=='string'||req.body.reason.trim().length<5||req.body.reason.trim().length>500)return res.status(400).json({code:'WALLET_EXTENDED_CANCEL_REASON_REQUIRED'});return res.json(await extendedWalletStatus(pool,{userId:Number(row.rows[0].cliente_id),key:row.rows[0].idempotency_key,cancel:true}));}}catch(e){return res.status(e.status??503).json({code:e.code??'WALLET_EXTENDED_ADMIN_RECONCILIATION_REQUIRED'});}
});
// POST /admin/pagamenti/:id/:action
router.post('/:id/:action', authMiddleware, requireRole('Admin', 'admin'), async (req, res) => {
  const { id, action } = req.params;
  
  try {
    const stripe = process.env.STRIPE_SECRET_KEY
      ? new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 1 })
      : null;
    const result = await reconcileAdminPayment({
      pool, stripe, corsaId: id, paymentId: req.body?.pagamento_id, action,
    });
    res.json({ success: true, message: 'Esito Stripe verificato e riconciliato', ...result });
  } catch (err) {
    console.error('❌ Errore SQL dettagliato:', err.message);
    const status = [400, 404, 409, 503].includes(err.status) ? err.status : 502;
    res.status(status).json({ error: status === 502 ? 'Verifica pagamento non riuscita' : err.message });
  }
});

export default router;
