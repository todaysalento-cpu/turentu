import test from 'node:test';
import assert from 'node:assert/strict';
import {parseBackfillOptions,requirePaidApiPermission,shouldStopPaidScript,isPaidScriptEntrypoint,enforceLiveScriptPermission} from '../services/google-api/paid-script-policy.js';
import {spawnSync} from 'node:child_process';
test('backfill default performs no operation and explicit bounded arguments required',()=>{
 assert.equal(parseBackfillOptions([]),null);
 assert.deepEqual(parseBackfillOptions(['--apply','--allow-paid-api','--limit=3']),{limit:3});
 for(const args of [['--apply'],['--apply','--allow-paid-api','--limit=0'],['--apply','--allow-paid-api','--limit=101'],['--apply','--allow-paid-api','--limit=1','--limit=2'],['--apply','--allow-paid-api','--limit=1','oops']])assert.throws(()=>parseBackfillOptions(args),/BACKFILL_REQUIRES/);
});
test('explicit paid permission and hard guard detection',()=>{
 assert.throws(()=>requirePaidApiPermission(['--live']),/EXPLICIT_PERMISSION/);
 requirePaidApiPermission(['--live','--allow-paid-api']);
 assert.equal(shouldStopPaidScript({code:'GOOGLE_GUARD_LIMIT_MONTHLY'}),true);
 assert.equal(shouldStopPaidScript({code:'ROUTING_INVALID'}),false);
});
test('backfill without args never loads DB or paid API',()=>{
 const r=spawnSync(process.execPath,['backfill_geometrie.js'],{encoding:'utf8'});
 assert.equal(r.status,0,r.stderr);
 assert.match(r.stdout,/Nessuna operazione/);
 const bad=spawnSync(process.execPath,['backfill_geometrie.js','--apply'],{encoding:'utf8'});
 assert.equal(bad.status,1);
 assert.match(bad.stderr,/BACKFILL_REQUIRES/);
});

test('live gateway requires permission for script paths but not server entrypoint',()=>{
 const path=process.cwd();
 assert.equal(isPaidScriptEntrypoint(path+'/scripts/live-job.mjs',path),true);
 assert.equal(isPaidScriptEntrypoint(path+'/services/search/test_key_map.js',path),true);
 assert.equal(isPaidScriptEntrypoint(path+'/server.js',path),false);
 assert.throws(()=>enforceLiveScriptPermission('GOOGLE',{entry:path+'/tests/check.js',args:[]}),/CLI_PERMISSION_REQUIRED/);
 enforceLiveScriptPermission('GOOGLE',{entry:path+'/tests/check.js',args:['--allow-paid-api']});
 enforceLiveScriptPermission('GOOGLE',{entry:path+'/server.js',args:[]});
});
