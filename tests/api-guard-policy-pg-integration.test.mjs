import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {blankPolicy} from '../services/google-api/api-guard-policy.js';
import {createPolicyStore} from '../services/google-api/api-guard-config-store.js';
test('migration and config audit on isolated in-memory PGlite',{skip:process.env.TURENTU_API_GUARD_TEST_PGLITE!=='1'},async()=>{
 const {PGlite}=await import('@electric-sql/pglite');
 const db=new PGlite();
 const query=(q,args)=>typeof q==='string'?db.query(q,args):db.query(q.text,q.values);
 const pool={query,connect:async()=>({query,release(){}})};
 try{
  await db.exec(readFileSync(new URL('../migrations/20261230_api_guard_control_v4.sql',import.meta.url),'utf8'));
  const s=createPolicyStore(pool);
  assert.equal((await s.get()).revision,'1');
  const p=blankPolicy();p.google.enabled=true;p.google.dailyMicroEur=1000000;p.google.monthlyMicroEur=20000000;p.google.rates.directions=10000;p.google.apiEnabled.directions=true;
  const row=await s.update({policy:p,reason:'Test isolated',confirmation:'CONFERMO',expectedRevision:'1'},'test');
  assert.equal(row.revision,'2');
  const logs=await s.audit();assert.equal(logs.length,2);assert.equal(logs[0].actor,'test');
  await assert.rejects(s.update({policy:p,reason:'Test stale',confirmation:'CONFERMO',expectedRevision:'1'},'test'),/REVISION_CONFLICT/);
 }finally{await db.close();}
});
