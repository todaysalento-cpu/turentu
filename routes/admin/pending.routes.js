import express from 'express';
import { pool } from '../../db/db.js';
import {
  refundPrivatePendingWalletTx
} from '../../services/payments/wallet-refund.service.js';

import {
  runTransactionWithRetry
} from '../../services/payments/transaction-retry.service.js';

import { authMiddleware, requireRole } from '../../middleware/auth.js';

const router = express.Router();

// Rotta per recuperare le richieste in stato di "pending"
router.get('/', authMiddleware, requireRole('Admin', 'admin'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        id, veicolo_id, cliente_id, start_datetime, prezzo, 
        origine_address, destinazione_address, stato, created_at 
      FROM pending 
      WHERE stato = 'pending' 
      ORDER BY created_at ASC
    `);
    
    res.json(result.rows);
  } catch (err) {
    console.error('Errore nel recupero dati pending:', err);
    res.status(500).json({ error: 'Errore nel recupero delle richieste in attesa' });
  }
});

// Rotta per aggiornare lo stato di una richiesta (es: 'approvato', 'rifiutato')
router.patch('/:id/update-status', authMiddleware, requireRole('Admin', 'admin'), async (req, res) => {
  const { id } = req.params;
  const { nuovo_stato } = req.body; 

  try {
    // PRODUCTION_WALLET_REJECTION_V2

    const result = await runTransactionWithRetry(
      pool,
      async client => {

        const locked = await client.query(`
          SELECT p.*,
            (
              COALESCE(left(p.payment_intent_id,7)
                = 'wallet_',false)
              OR EXISTS (
                SELECT 1
                FROM public.transazioni_wallet w
                WHERE w.tipo = 'pagamento_corsa'
                  AND w.riferimento_id =
                    p.request_id::text
              )
            ) AS wallet_protected
          FROM public.pending p
          WHERE p.id = $1
          FOR UPDATE OF p NOWAIT
        `,[id]);

        if(locked.rowCount === 0) {
          return locked;
        }

        const pending = locked.rows[0];

        if(pending.wallet_protected) {

          if(nuovo_stato === pending.stato) {
            return locked;
          }

          if(!['rifiutata','rifiutato'].includes(
            nuovo_stato
          )) {
            throw Object.assign(
              new Error('WALLET_ADMIN_TRANSITION_BLOCKED'),
              {
                code:'WALLET_ADMIN_TRANSITION_BLOCKED',
                status:409
              }
            );
          }

          await refundPrivatePendingWalletTx(
            client,id,'rejected'
          );

          return client.query(
            'SELECT * FROM public.pending WHERE id=$1',
            [id]
          );
        }

        return client.query(
          'UPDATE pending SET stato = $1 WHERE id = $2 RETURNING *',
          [nuovo_stato,id]
        );
      }
    );
    
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Richiesta non trovata' });
    }
    
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('Errore aggiornamento stato pending:', err);
    res.status(err.status === 409 ? 409 : 500).json({
      error: 'Errore aggiornamento stato',
      ...(err.status === 409 ? {code:err.code} : {})
    });
  }
});

export default router;