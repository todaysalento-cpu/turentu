import test from 'node:test';
import assert from 'node:assert/strict';
import {blankPolicy,normalizePolicy,providerConfig,enforceCeilings} from '../services/google-api/api-guard-policy.js';
import {createPolicyStore} from '../services/google-api/api-guard-config-store.js';
import {renderControlCenter} from '../services/google-api/api-control-view.js';
import {readFileSync} from 'node:fs';
const clone=o=>JSON.parse(JSON.stringify(o));
const active=()=>{
 const p=blankPolicy();Object.assign(p.google,{enabled:true,dailyMicroEur:1000000,monthlyMicroEur:20000000,blockedGroups:[]});
 p.google.apiEnabled.directions=true;p.google.rates.directions=10000;
 return p;
};
test('blank migration policy is valid and disabled; rejects extra credentials and invalid rates',()=>{
 assert.equal(normalizePolicy(blankPolicy()).google.enabled,false);
 const migration=readFileSync(new URL('../migrations/20261230_api_guard_control_v4.sql',import.meta.url),'utf8');
 const json=migration.match(/VALUES\(true,1,'([\s\S]*?)'::jsonb/)[1];
 assert.deepEqual(normalizePolicy(JSON.parse(json)),normalizePolicy(blankPolicy()));
 const p=active();assert.equal(normalizePolicy(p).google.enabled,true);
 p.google.rates.directions=0;assert.throws(()=>normalizePolicy(p),/POLICY_INVALID/);
 const q=blankPolicy();q.google.apiKey='secret';assert.throws(()=>normalizePolicy(q),/POLICY_INVALID/);
 const a=active();a.google.dailyMicroEur=a.google.monthlyMicroEur+1;assert.throws(()=>normalizePolicy(a),/POLICY_INVALID/);
});
test('policy validates thresholds and caps; module blocks match source or caller',()=>{
 const p=active();p.google.blockedGroups=['ncc'];p.google.apiCaps.directions=10000;
 assert.equal(providerConfig({policy:normalizePolicy(p),revision:'1'},'google','directions','ncc-routing-matrix','pixel-worker').reason,'MODULE_DISABLED');
 p.google.warningPercent=101;assert.throws(()=>normalizePolicy(p),/POLICY_INVALID/);
});
function poolDouble(){
 let row={revision:'1',policy:normalizePolicy(blankPolicy()),updated_at:'2026-12-30',updated_by:'migration'};
 let pending=null,logs=[],commit=false,released=false,failAudit=false;
 const query=async(q,args)=>{
  const sql=typeof q==='string'?q:q.text;
  if(sql==='BEGIN'){pending=clone(row);commit=false;return {rows:[]};}
  if(sql.startsWith('SET LOCAL'))return {rows:[]};
  if(sql.startsWith('SELECT revision::text,policy'))return {rows:[clone(pending??row)]};
  if(sql.startsWith('UPDATE public.api_guard_policy_v4')){pending={revision:String(Number(row.revision)+1),policy:JSON.parse(args[0]),updated_by:args[1],updated_at:'now'};return {rows:[clone(pending)]};}
  if(sql.startsWith('INSERT INTO public.api_guard_policy_audit_v4')){
    if(failAudit)throw new Error('test audit failed');
    logs.push({revision:args[0],actor:args[1],reason:args[2],before_policy:JSON.parse(args[3]),after_policy:JSON.parse(args[4])});return {rows:[]};
  }
  if(sql==='COMMIT'){row=clone(pending);pending=null;commit=true;return {rows:[]};}
  if(sql==='ROLLBACK'){pending=null;return {rows:[]};}
  if(sql.startsWith('SELECT revision::text,actor'))return {rows:clone(logs)};
  throw new Error('unexpected query');
 };
 return {pool:{query,connect:async()=>({query,release:()=>{released=true;}})},failAudit:()=>{failAudit=true;},checks:()=>({commit,released})};
}
const body=(revision,policy)=>({expectedRevision:revision,policy,reason:'Verifica configurazione',confirmation:'CONFERMO'});
test('store requires consent and verified actor, rejects stale revision, writes audit before commit',async()=>{
 const x=poolDouble(),s=createPolicyStore(x.pool);
 assert.equal((await s.get()).revision,'1');
 await assert.rejects(s.update({...body('1',active()),confirmation:'no'},'42'),/CONFIRMATION_REQUIRED/);
 await assert.rejects(s.update(body('1',active()),''),/ACTOR_REQUIRED/);
 const next=await s.update(body('1',active()),'42');
 assert.equal(next.revision,'2');
 assert.equal((await s.audit())[0].actor,'42');
 assert.equal((await s.audit())[0].before_policy.google.enabled,false);
 assert.equal((await s.audit())[0].after_policy.google.enabled,true);
 assert.deepEqual(x.checks(),{commit:true,released:true});
 await assert.rejects(s.update(body('1',blankPolicy()),'42'),/REVISION_CONFLICT/);
 assert.equal((await s.get()).revision,'2');
});
test('audit failure rolls back configuration',async()=>{
 const x=poolDouble(),s=createPolicyStore(x.pool);
 x.failAudit();await assert.rejects(s.update(body('1',active()),'42'),/audit failed/);
 assert.equal((await s.get()).revision,'1');
});
test('control view renders local preview and protected nonce script without credential fields',()=>{
 const html=renderControlCenter({nonce:'nonce-test'});
 assert.match(html,/nonce="nonce-test"/);assert.match(html,/Centro controllo API/);
 assert.match(html,/preview:false/);assert.match(html,/CONFERMO/);
 assert.doesNotMatch(html,/localStorage|sessionStorage/);
 assert.match(renderControlCenter({preview:true}),/preview:true/);
});

test('technical ceilings prevent an administrator from raising beyond startup guardrails',()=>{
 const p=active();p.google.monthlyMicroEur=101000000;
 assert.throws(()=>enforceCeilings(normalizePolicy(p),{}),/HARD_CEILING/);
 assert.equal(enforceCeilings(normalizePolicy(p),{API_GUARD_GOOGLE_MAX_MONTHLY_MICRO_EUR:'200000000'}).google.monthlyMicroEur,101000000);
});

test('V5 old policy gets safety ceilings; editable caps cannot exceed hard ceiling',()=>{
 const p=active();delete p.google.dailyUnitCaps;
 const n=normalizePolicy(p);
 assert.deepEqual(n.google.dailyUnitCaps,{distance_matrix:322,directions:322,geocoding:100,places_autocomplete:100,places_details:161,places_text_search:100,places_nearby_search:100});
 n.google.dailyUnitCaps.directions=0;
 assert.equal(normalizePolicy(n).google.dailyUnitCaps.directions,0);
 n.google.dailyUnitCaps.directions=323;
 assert.throws(()=>normalizePolicy(n),/POLICY_INVALID/);
 n.google.dailyUnitCaps.directions=1.5;
 assert.throws(()=>normalizePolicy(n),/POLICY_INVALID/);
 delete n.google.dailyUnitCaps.directions;
 assert.throws(()=>normalizePolicy(n),/POLICY_INVALID/);
});

test('V5 rejects obsolete writes omitting daily caps rather than resetting them',async()=>{
 const x=poolDouble(),s=createPolicyStore(x.pool);
 const p=active();delete p.google.dailyUnitCaps;
 await assert.rejects(s.update(body('1',p),'42'),/POLICY_INVALID/);
 assert.equal((await s.get()).revision,'1');
});
