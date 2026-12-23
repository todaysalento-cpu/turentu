import express from 'express';
import { pool } from '../../db/db.js';
import { authMiddleware, requireRole } from '../../middleware/auth.js';
import { vehicleChecks, vehicleOverview, vehicleOverviewJoins } from './vehicle-overview.js';

import { runTransactionWithRetry } from '../../services/payments/transaction-retry.service.js';
import { assertCurrentAdmin, vehicleId, commercialState, configureVehicle,
  reviewDocument, setVerification, setCommercialEnabled } from '../../services/production-guard/vehicle-commercial-management.service.js';
import { refreshVehicleCommercialCache } from '../../utils/vehicle-commercial-cache.js';

const router = express.Router();
const admin = [authMiddleware, requireRole('admin', 'Admin')];
function failure(res,error) {
  const conflict=['55P03','40P01','40001'].includes(error.code);
  const status=error.status || (conflict?409:500);
  if(status===500) console.error('[RC6 ADMIN]',error.code||error.name);
  const code=conflict?'VEHICLE_BUSY':error.status?error.code:'VEHICLE_OPERATION_FAILED';
  return res.status(status).json({success:false,code,error:code});
}
function mutation(operation) {
  return async(req,res)=>{
    res.set('Cache-Control','no-store');
    try{
      const id=vehicleId(req.params.id);
      if(!req.body || typeof req.body!=='object' || Array.isArray(req.body))
        return res.status(400).json({error:'INVALID_BODY'});
      const state=await runTransactionWithRetry(pool,async db=>{
        await assertCurrentAdmin(db,req.user.id,true);
        const result=await operation(db,id,req);
        const {rows:[vehicle]}=await db.query('SELECT * FROM public.veicolo WHERE id=$1',[id]);
        return {...result,veicolo:vehicle,commerciale:result.veicolo};
      });
      const cache=await refreshVehicleCommercialCache(id);
      return res.json({success:true,...state,cache});
    }catch(error){return failure(res,error);}
  };
}

// GET: Lista veicoli
// Ho aggiunto un log di debug interno per vedere cosa arriva dal token
router.get('/', authMiddleware, requireRole('admin', 'Admin'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await assertCurrentAdmin(pool,req.user.id);
    const result = await pool.query(`
      SELECT v.*, u.nome AS nome_autista, u.email AS email_autista, u.modalita_operativa,
        ${vehicleChecks}, ${vehicleOverview}
      FROM veicolo v
      LEFT JOIN utente u ON v.driver_id = u.id
      ${vehicleOverviewJoins}
      WHERE u.eliminato_il IS NULL AND v.stato IS DISTINCT FROM 'eliminato'
      ORDER BY v.created_at DESC NULLS LAST, v.id DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Errore GET veicoli:', err);
    return failure(res,err);
  }
});

router.get('/:id/commerciale', ...admin, async(req,res)=>{
  res.set('Cache-Control','no-store');
  try {
    const id=vehicleId(req.params.id);
    // Consistent read without locking financial operations.
    const db=await pool.connect();
    let discard=false;
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await assertCurrentAdmin(db,req.user.id);
      const state=await commercialState(db,id);
      await db.query('COMMIT');
      return res.json(state);
    } catch(error) {
      await db.query('ROLLBACK').catch(()=>{discard=true;});
      throw error;
    } finally {db.release(discard);}
  }catch(error){return failure(res,error);}
});
router.patch('/:id/documentazione', ...admin, mutation((db,id,req)=>configureVehicle(db,id,req.body)));
router.patch('/:id/documenti/:documentId', ...admin, mutation((db,id,req)=>reviewDocument(db,id,vehicleId(req.params.documentId),req.body)));
router.patch('/:id/commerciale', ...admin, mutation((db,id,req)=>setCommercialEnabled(db,id,req.body)));
router.patch('/:id/stato', ...admin, mutation((db,id,req)=>setVerification(db,id,req.body.stato_verifica)));

export default router;
