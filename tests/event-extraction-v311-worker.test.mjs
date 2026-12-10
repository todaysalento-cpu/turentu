import test from 'node:test';
import assert from 'node:assert/strict';
import {runEventExtractionCycle} from '../workers/event-extraction.worker.js';
const url='https://iltaccodibacco.it/puglia/';
function fixture(n=1250){
 let queue=null, snapshot=null, scans=0, denied=false, fail=false, failCursor=false, pages=[url];
 const finishes=[], batches=[], imported=new Set();
 const schede=Array.from({length:n},(_,i)=>({titolo:`Evento test ${i}`,comune:'Lecce',sede:'Teatro',data:'2099-12-09T20:00',url,specificRef:`test:${i}`}));
 const query=async(sql,args=[])=>{
  const ok={rows:[],rowCount:1};
  if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:true}]};
  if(sql.includes('pg_advisory_unlock'))return ok;
  if(sql==='BEGIN'){snapshot=structuredClone(queue);return ok;}
  if(sql==='COMMIT')return ok;
  if(sql==='ROLLBACK'){queue=snapshot;return ok;}
  if(sql.trim().startsWith('SELECT s.id,s.dominio'))return {rows:[{id:1,dominio:'iltaccodibacco.it',pagine_anteprima_eventi:pages,consecutive_failures:0}]};
  if(sql.includes('SELECT * FROM public.event_extraction_queue'))return {rows:queue?[structuredClone(queue)]:[]};
  if(sql.includes('SELECT 1 FROM public.event_image_sources')||sql.includes('FOR SHARE OF s,q'))return {...ok,rowCount:denied?0:1};
  if(sql.includes('INSERT INTO public.event_extraction_queue')){queue={domain:args[1],pages:args[2],payload:JSON.parse(args[3]),cursor_pos:0};return ok;}
  if(sql.includes('UPDATE public.event_extraction_queue')){if(failCursor){failCursor=false;throw Error('simulated cursor failure');}queue.cursor_pos=args[1];return ok;}
  if(sql.includes('DELETE FROM public.event_extraction_queue')){queue=null;return ok;}
  if(sql.includes('last_result=$4::jsonb')){finishes.push({status:args[1],result:JSON.parse(args[3])});return ok;}
  if(sql.includes('UPDATE public.event_extraction_schedule'))return ok;
  throw Error('Unexpected SQL: '+sql);
 };
 const run=()=>runEventExtractionCycle({db:{connect:async()=>({query,release(){}}),query},env:{EVENT_EXTRACTION_WORKER_ENABLED:'true',EVENT_EXTRACTION_PROGRESSIVE_ENABLED:'true',EVENT_EXTRACTION_AUTO_IMPORT_ENABLED:'true'},extract:async()=>{scans++;return {stato_estrazione:'COMPLETED',schede,apiCandidates:[]};},importer:async(client,data,source,opts)=>{await opts.authorize(client);if(fail){fail=false;throw Error('simulated import failure');}batches.push(data.candidati.length);let inseriti=0;for(const c of data.candidati){if(!imported.has(c.ref)){imported.add(c.ref);inseriti++;}}return {inseriti};}});
 return {run,finishes,batches,imported,get queue(){return queue;},get scans(){return scans;},failImport(){fail=true;},failCursor(){failCursor=true;},deny(){denied=true;},changePages(){pages=[url+'nuova/'];}};
}
test('V311 1250 candidates, 13 cycles, one extraction',async()=>{const f=fixture();for(let i=0;i<13;i++){await f.run();assert.equal(f.finishes.at(-1).result.progress.processed,Math.min((i+1)*100,1250));}assert.equal(f.scans,1);assert.deepEqual(f.batches,[...Array(12).fill(100),50]);assert.equal(f.imported.size,1250);assert.equal(f.queue,null);assert.equal(f.finishes.at(-1).status,'completed');});
test('V311 import failure preserves cursor and retry resumes',async()=>{const f=fixture(250);await f.run();f.failImport();await f.run();assert.equal(f.queue.cursor_pos,100);assert.equal(f.finishes.at(-1).status,'error');await f.run();await f.run();assert.equal(f.scans,1);assert.equal(f.imported.size,250);assert.equal(f.queue,null);});
test('V311 cursor failure replays batch with idempotent mock importer',async()=>{const f=fixture(250);f.failCursor();await f.run();assert.equal(f.queue.cursor_pos,0);assert.equal(f.imported.size,100);await f.run();await f.run();await f.run();assert.equal(f.imported.size,250);assert.equal(f.scans,1);assert.equal(f.queue,null);});
test('V311 revoked authorization blocks next batch',async()=>{const f=fixture(250);await f.run();f.deny();await f.run();assert.equal(f.queue.cursor_pos,100);assert.equal(f.imported.size,100);assert.equal(f.finishes.at(-1).result.reason,'AUTHORIZATION_CHANGED');});
test('V311 changed pages discard stale queue and extract again',async()=>{const f=fixture(250);await f.run();f.changePages();await f.run();assert.equal(f.scans,2);assert.equal(f.queue.cursor_pos,100);assert.deepEqual(f.queue.pages,[url+'nuova/']);});
