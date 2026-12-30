import express from 'express';
import {randomBytes} from 'node:crypto';
import { externalApiReport,externalApiHistory } from '../../services/google-api/google-api-guard.service.js';
import { renderApiMonitor } from '../../services/google-api/api-monitor-view.js';
import { adminConfigEnabled,livePolicyStore } from '../../services/google-api/api-guard-config-store.js';
import {blankPolicy,normalizePolicy,policyCeilings,enforceCeilings,GOOGLE_DAILY_UNIT_CEILINGS} from '../../services/google-api/api-guard-policy.js';
import {renderControlCenter} from '../../services/google-api/api-control-view.js';

const router=express.Router();
// Mounted AFTER authMiddleware and requireRole(Admin) in routes/admin/index.js.
router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
const safeError=(res,e)=>{
  const allowed=['API_GUARD_POLICY_INVALID','API_GUARD_UPDATE_INVALID','API_GUARD_ACTOR_REQUIRED',
    'API_GUARD_CONFIRMATION_REQUIRED','API_GUARD_REASON_REQUIRED','API_GUARD_REVISION_CONFLICT',
    'API_GUARD_POLICY_UNAVAILABLE','API_GUARD_GEO_LEGACY_CAP','API_GUARD_CONFIG_DISABLED','API_GUARD_HARD_CEILING','API_GUARD_CEILING_INVALID'];
  const known=allowed.includes(e?.code);
  return res.status(known?e.status:503).json({error:known?e.code:'API_MONITOR_UNAVAILABLE'});
};
function capabilities(){
  return {dynamicConfig:adminConfigEnabled(),googleKeyConfigured:Boolean(process.env.GOOGLE_MAPS_API_KEY?.trim()),
    geoapifyKeyConfigured:Boolean(process.env.GEOAPIFY_API_KEY?.trim()),geoFallbackEnabled:process.env.GEO_FALLBACK_ENABLED==='true',
    legacyGeoDailyCredits:Number(process.env.GEOAPIFY_DAILY_CREDIT_LIMIT??2500),ceilings:policyCeilings(),googleDailyUnitCeilings:GOOGLE_DAILY_UNIT_CEILINGS};
}
function actorFrom(req){
  const u=req.user;
  const raw=u?.id??u?.userId??u?.id_utente??u?.utente_id??u?.sub;
  return raw===undefined||raw===null?'':String(raw);
}
router.get('/',async (_req,res)=>{
  try{return res.json(await externalApiReport());}catch(e){return safeError(res,e);}
});
router.get('/view',async (_req,res)=>{
  try {
    res.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    return res.type('html').send(renderApiMonitor(await externalApiReport()));
  }catch(e){return safeError(res,e);}
});
router.get('/config',async (_req,res)=>{
  try {
    const caps=capabilities();
    if(!caps.dynamicConfig)return res.json({capabilities:caps,revision:null,policy:blankPolicy(),readOnly:true});
    const snapshot=await (await livePolicyStore()).get();
    return res.json({...snapshot,capabilities:caps,readOnly:false});
  }catch(e){return safeError(res,e);}
});
router.put('/config',async (req,res)=>{
  try {
    if(!adminConfigEnabled())return res.status(409).json({error:'API_GUARD_CONFIG_DISABLED'});
    // Reject simple cross-site form posts; auth still required by parent router.
    if(!req.is('application/json')||req.get('X-API-Guard-Confirm')!=='yes')return res.status(400).json({error:'API_GUARD_CONFIRMATION_REQUIRED'});
    const p=enforceCeilings(normalizePolicy(req.body?.policy));
    const caps=capabilities();
    if(p.geoapify.enabled&&(!Number.isSafeInteger(caps.legacyGeoDailyCredits)||p.geoapify.dailyCredits>caps.legacyGeoDailyCredits))
      return res.status(400).json({error:'API_GUARD_GEO_LEGACY_CAP'});
    const next=await (await livePolicyStore()).update(req.body,actorFrom(req));
    return res.json({...next,capabilities:caps,readOnly:false});
  }catch(e){return safeError(res,e);}
});
router.get('/audit',async (_req,res)=>{
  if(!adminConfigEnabled())return res.status(409).json({error:'API_GUARD_CONFIG_DISABLED'});
  try{return res.json({items:await (await livePolicyStore()).audit()});}catch(e){return safeError(res,e);}
});
function daysFrom(req){
  if(req.query.days===undefined)return 30;
  if(typeof req.query.days!=='string'||!/^\d{1,2}$/.test(req.query.days))return null;
  const n=Number(req.query.days);return n>=1&&n<=90?n:null;
}
router.get('/history',async (req,res)=>{
  const days=daysFrom(req);if(days===null)return res.status(400).json({error:'INVALID_DAYS'});
  try{return res.json(await externalApiHistory(days));}catch(e){return safeError(res,e);}
});
router.get('/history.csv',async (req,res)=>{
  const days=daysFrom(req);if(days===null)return res.status(400).json({error:'INVALID_DAYS'});
  try{
    const h=await externalApiHistory(days);
    const keys=['date','provider','observed','authorizedRequests','reservedUnits','reservedMicroEur','reservedCredits','blocked','httpError','transportError','policyAbort'];
    const csv=[keys.join(','),...[...h.google,...h.geoapify].map(r=>keys.map(k=>r[k]??'').join(','))].join('\r\n');
    return res.attachment('turentu-api-history.csv').type('text/csv').send(csv);
  }catch(e){return safeError(res,e);}
});
router.get('/control',(_req,res)=>{
  const nonce=randomBytes(18).toString('base64');
  res.set('Content-Security-Policy',"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  return res.type('html').send(renderControlCenter({nonce}));
});
export default router;
