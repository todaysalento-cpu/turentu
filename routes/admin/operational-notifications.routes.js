import express from 'express';
import { pool } from '../../db/db.js';
import { kinds } from '../../services/notifications/admin-operational.service.js';

const router=express.Router();
// Mounted only under the existing authenticated admin router; recheck current DB role.
router.use(async(req,res,next)=>{
  try {
    const {rowCount}=await pool.query("SELECT id FROM utente WHERE id=$1 AND lower(btrim(tipo))='admin' AND eliminato_il IS NULL",[req.user.id]);
    if(!rowCount) return res.status(403).json({error:'Permesso negato'});
    res.set('Cache-Control','no-store'); next();
  } catch {res.status(503).json({error:'Notifiche non disponibili'});}
});
router.get('/preferences',async(req,res)=>{
  try {
    const {rows}=await pool.query('SELECT kind,email,push FROM admin_operational_preferences WHERE admin_id=$1',[req.user.id]);
    res.json(kinds.map(kind=>rows.find(r=>r.kind===kind)||{kind,email:true,push:true}));
  } catch {res.status(503).json({error:'Preferenze non disponibili'});}
});
router.put('/preferences/:kind',async(req,res)=>{
  const {kind}=req.params; const {email,push}=req.body||{};
  if(!kinds.includes(kind)||typeof email!=='boolean'||typeof push!=='boolean') return res.status(400).json({error:'Preferenze non valide'});
  try {
    await pool.query(`INSERT INTO admin_operational_preferences(admin_id,kind,email,push) VALUES($1,$2,$3,$4)
      ON CONFLICT(admin_id,kind) DO UPDATE SET email=excluded.email,push=excluded.push`,[req.user.id,kind,email,push]);
    res.json({kind,email,push});
  } catch {res.status(503).json({error:'Salvataggio non disponibile'});}
});
router.get('/deliveries',async(req,res)=>{
  try {
    const {rows}=await pool.query(`SELECT d.notification_id,e.kind,e.entity_id,e.created_at,d.channel,d.status,d.attempts,d.finished_at,d.last_error
      FROM admin_operational_deliveries d JOIN admin_operational_events e ON e.id=d.event_id
      WHERE d.admin_id=$1 ORDER BY d.id DESC LIMIT 100`,[req.user.id]);
    res.json(rows);
  } catch {res.status(503).json({error:'Storico non disponibile'});}
});
export default router;
