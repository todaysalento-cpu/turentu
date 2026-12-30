import {normalizePolicy,policyError} from './api-guard-policy.js';
const READ="SELECT revision::text,policy,updated_at,updated_by FROM public.api_guard_policy_v4 WHERE singleton=true";
function checked(row){
  if(!row||!/^\d{1,15}$/.test(row.revision))throw policyError('API_GUARD_POLICY_UNAVAILABLE',503);
  return {...row,policy:normalizePolicy(row.policy)};
}
function updateInput(body,actor){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='confirmation,expectedRevision,policy,reason')throw policyError('API_GUARD_UPDATE_INVALID');
  if(typeof actor!=='string'||actor.length===0||actor.length>150||/[\x00-\x1f]/.test(actor))throw policyError('API_GUARD_ACTOR_REQUIRED',403);
  if(body.confirmation!=='CONFERMO'||typeof body.expectedRevision!=='string'||!/^\d{1,15}$/.test(body.expectedRevision))throw policyError('API_GUARD_CONFIRMATION_REQUIRED');
  if(typeof body.reason!=='string'||body.reason.trim().length<5||body.reason.length>500||/[\x00-\x1f]/.test(body.reason))throw policyError('API_GUARD_REASON_REQUIRED');
  // Old V4 rows can be read with defaults, but an obsolete client must not
  // silently reset a lowered cap by omitting the new fields on update.
  if(!Object.hasOwn(body.policy?.google??{},'dailyUnitCaps'))throw policyError('API_GUARD_POLICY_INVALID');
  return {expectedRevision:body.expectedRevision,reason:body.reason.trim(),policy:normalizePolicy(body.policy)};
}
export function createPolicyStore(pool){
  async function get(){
    const {rows}=await pool.query({text:READ,query_timeout:2500});
    return checked(rows[0]);
  }
  async function update(body,actor){
    const data=updateInput(body,actor);
    const c=await pool.connect();
    let began=false, rollbackFailed=false;
    try {
      await c.query('BEGIN');began=true;
      await c.query("SET LOCAL lock_timeout='3s'");
      await c.query("SET LOCAL statement_timeout='5s'");
      const old=checked((await c.query(READ+' FOR UPDATE')).rows[0]);
      if(old.revision!==data.expectedRevision)throw policyError('API_GUARD_REVISION_CONFLICT',409);
      const next=checked((await c.query("UPDATE public.api_guard_policy_v4 SET revision=revision+1, policy=$1::jsonb, updated_at=now(),updated_by=$2 WHERE singleton=true AND revision=$3::bigint RETURNING revision::text,policy,updated_at,updated_by",[JSON.stringify(data.policy),actor,old.revision])).rows[0]);
      await c.query("INSERT INTO public.api_guard_policy_audit_v4(revision,actor,reason,before_policy,after_policy) VALUES($1::bigint,$2,$3,$4::jsonb,$5::jsonb)",[next.revision,actor,data.reason,JSON.stringify(old.policy),JSON.stringify(next.policy)]);
      await c.query('COMMIT');began=false;return next;
    } catch(e){if(began)try{await c.query('ROLLBACK');}catch{rollbackFailed=true;}throw e;}
    finally {c.release(rollbackFailed);}
  }
  async function audit(){
    const {rows}=await pool.query({text:"SELECT revision::text,actor,reason,before_policy,after_policy,changed_at FROM public.api_guard_policy_audit_v4 ORDER BY revision DESC LIMIT 100",query_timeout:2500});
    return rows;
  }
  return {get,update,audit};
}
export const adminConfigEnabled=()=>process.env.API_GUARD_ADMIN_CONFIG_ENABLED==='true';
let store;
export async function livePolicyStore(){
  const {pool}=await import('../../db/db.js');
  return store??=createPolicyStore(pool);
}
export async function getLivePolicy(){
  return (await livePolicyStore()).get();
}
