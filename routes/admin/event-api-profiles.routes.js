import express from 'express';
import { verifyAndSaveApiProfile, approveApiProfile } from '../../services/eventi/event-api-profile-store.service.js';
import { createApiTransport } from '../../services/eventi/event-api-transport.service.js';
import { executeApprovedApiProfile } from '../../services/eventi/event-api-execution.service.js';

const validId = v => typeof v === 'string' && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n;
const guard = b => typeof b?.expectedConfigHash === 'string' && /^[a-f0-9]{64}$/.test(b.expectedConfigHash) && validId(String(b.expectedRevision ?? ''));
export function createEventApiProfilesRouter({db, invalidate = () => {}}) {
 const router = express.Router();
 let busy = false;
 const load = async id => (await db.query(`SELECT p.*, s.dominio AS source_domain, s.estrazione_eventi_abilitata AS source_enabled FROM public.event_api_profiles p JOIN public.event_image_sources s ON s.id=p.source_id WHERE p.id=$1`, [id])).rows[0];
 const wrap = fn => async (req,res,next) => {
  res.set('Cache-Control','private, no-store');
  if(req.params.id && !validId(req.params.id)) return res.status(400).json({error:'INVALID_ID'});
  try { await fn(req,res); } catch(error) { next(error); }
 };
 router.get('/',wrap(async(req,res)=>{
  const after = req.query.after ?? '0';
  if(after !== '0' && !validId(after)) return res.status(400).json({error:'INVALID_CURSOR'});
  const {rows}=await db.query(`SELECT p.id,p.source_id,p.status,p.endpoint_url,p.config_hash,p.revision,p.quality_score,p.last_checked_at,s.dominio AS source_domain FROM public.event_api_profiles p JOIN public.event_image_sources s ON s.id=p.source_id WHERE p.id>$1 ORDER BY p.id LIMIT 100`,[after]);
  res.json({profiles:rows,next:rows.length===100?String(rows.at(-1).id):null});
 }));
 router.get('/:id',wrap(async(req,res)=>{const p=await load(req.params.id); return p?res.json({profile:p}):res.status(404).json({error:'NOT_FOUND'});}));
 const mutation = fn => wrap(async(req,res)=>{
  if(!guard(req.body)) return res.status(400).json({error:'INVALID_GUARD'});
  if(busy) return res.status(409).json({error:'BUSY'});
  busy=true;
  try {
   const p=await load(req.params.id);
   if(!p) return res.status(404).json({error:'NOT_FOUND'});
   if(p.config_hash!==req.body.expectedConfigHash || String(p.revision)!==String(req.body.expectedRevision)) return res.status(409).json({error:'STALE_PROFILE'});
   await fn(req,res,p);
  } finally {busy=false;}
 });
 router.post('/:id/verifica',mutation(async(req,res,p)=>{
  const config=req.body.paginationConfig;
  if(!config || !['page','offset','cursor','single'].includes(config.mode)) return res.status(400).json({error:'INVALID_PAGINATION'});
  if(p.status!=='candidate'||p.source_enabled!==true) return res.status(409).json({error:'NOT_VERIFIABLE'});
  const transport=createApiTransport({domain:p.source_domain,allowCursor:config.mode==='cursor'});
  const fetchJson=async url=>{
   const current=await load(p.id);
   if(!current || current.status!=='candidate'||current.source_enabled!==true||current.source_domain!==p.source_domain||current.config_hash!==p.config_hash||String(current.revision)!==String(p.revision)) throw new Error('API_AUTHORIZATION_CHANGED');
   return transport(url);
  };
  const result=await verifyAndSaveApiProfile(db,p.id,{paginationConfig:config,fetchJson,maxPages:10,maxRecords:500});
  if(result.verified) invalidate(p.source_domain);
  res.status(result.verified?200:422).json(result);
 }));
 for(const [action,status] of [['approva','candidate'],['riattiva','suspended']]) router.post('/:id/'+action,mutation(async(req,res,p)=>{
  if(p.status!==status) return res.status(409).json({error:'INVALID_STATUS'});
  const updated=await approveApiProfile(db,p.id,{expectedConfigHash:p.config_hash,expectedRevision:p.revision});
  if(!updated) return res.status(409).json({error:'NOT_APPROVABLE'});
  invalidate(p.source_domain); res.json({profile:updated});
 }));
 router.post('/:id/sospendi',mutation(async(req,res,p)=>{
  const {rows:[updated]}=await db.query(`UPDATE public.event_api_profiles SET status='suspended',revision=revision+1,updated_at=NOW() WHERE id=$1 AND status='approved' AND config_hash=$2 AND revision=$3 RETURNING *`,[p.id,p.config_hash,p.revision]);
  if(!updated) return res.status(409).json({error:'NOT_SUSPENDABLE'});
  invalidate(p.source_domain); res.json({profile:updated});
 }));
 router.post('/:id/estrai',mutation(async(req,res,p)=>{
  const result=await executeApprovedApiProfile(db,p.id);
  invalidate(p.source_domain);
  // Diagnostics only: use the existing source preview for importable events.
  const {events,...diagnostics}=result;
  res.json({...diagnostics,eventCount:events.length});
 }));
 return router;
}
