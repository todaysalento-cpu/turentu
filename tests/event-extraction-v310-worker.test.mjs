import test from 'node:test';
import assert from 'node:assert/strict';
import {runEventExtractionCycle} from '../workers/event-extraction.worker.js';

const url='https://iltaccodibacco.it/puglia/';
const env={EVENT_EXTRACTION_WORKER_ENABLED:'true',EVENT_EXTRACTION_REVIEW_PERSIST_ENABLED:'true',EVENT_EXTRACTION_AUTO_IMPORT_ENABLED:'false'};
function fixture(){
 const stored=new Map(), finishes=[]; let authorized=true, pagesMatch=true, imports=0, releases=0;
 const query=async(sql,args=[])=>{
  if(sql.includes('pg_try_advisory_lock')) return {rows:[{locked:true}]};
  if(sql.includes('pg_advisory_unlock')) return {rows:[{}]};
  if(sql.includes('SELECT s.id,s.dominio')) return {rows:[{id:1,dominio:'iltaccodibacco.it',pagine_anteprima_eventi:[url],consecutive_failures:0}]};
  if(sql.includes('SELECT 1 FROM public.event_image_sources')) return {rowCount:authorized?1:0,rows:[]};
  if(sql.includes('INSERT INTO public.event_extraction_review')){
   assert.match(sql,/ON CONFLICT\(source_id,external_ref\) DO UPDATE/);
   assert.match(sql,/s\.pagine_anteprima_eventi=\$4::text\[\]/);
   assert.deepEqual(args[3],[url]);
   if(authorized&&pagesMatch) stored.set(args[1],JSON.parse(args[2]));
   return {rowCount:authorized&&pagesMatch?1:0,rows:[]};
  }
  if(sql.includes('last_result=$4::jsonb')) {finishes.push({status:args[1],result:JSON.parse(args[3])});return {rowCount:1,rows:[]};}
  if(sql.includes('UPDATE public.event_extraction_schedule')) return {rowCount:1,rows:[]};
  throw Error('Unexpected SQL: '+sql);
 };
 const db={connect:async()=>({query,release(){releases++;}}),query};
 const run=async(title='Evento incompleto',overrides={})=>runEventExtractionCycle({db,env:{...env,...overrides},importer:async()=>{imports++;throw Error('Unexpected import');},extract:async()=>({stato_estrazione:'PARTIAL',apiCandidates:[],specificDiagnostics:{nextOffset:25},specificReview:[{ref:'period:1',url,titolo:title}],schede:[{specificRef:'missing:1',titolo:'Senza orario',comune:'Lecce',sede:'Teatro',data:'2099-12-09',url},{specificRef:'past:1',titolo:'Passato',comune:'Lecce',sede:'Teatro',data:'2000-12-09T20:00',url},{specificRef:'valid:1',titolo:'Futuro',comune:'Lecce',sede:'Teatro',data:'2099-12-09T20:00',url}]})});
 return {stored,finishes,run,deny(){authorized=false;},changePages(){pagesMatch=false;},get imports(){return imports;},get releases(){return releases;}};
}
test('V310 dry-run persists incomplete candidates, updates same refs and retains cursor',async()=>{
 const f=fixture();await f.run();assert.equal(f.finishes.at(-1)?.status,'partial');assert.equal(f.stored.size,2);assert.ok(f.stored.has('missing:1'));assert.ok(!f.stored.has('past:1'));assert.equal(f.finishes.at(-1).result.eligible,1);assert.equal(f.finishes.at(-1).result.specificDiagnostics.nextOffset,25);assert.equal(f.finishes.at(-1).result.dryRun,true);await f.run('Aggiornato');assert.equal(f.stored.size,2);assert.equal(f.stored.get('period:1').titolo,'Aggiornato');assert.equal(f.imports,0);assert.equal(f.releases,2);
});
test('V310 disabled persistence does not write',async()=>{const f=fixture();await f.run('Test',{EVENT_EXTRACTION_REVIEW_PERSIST_ENABLED:'false'});assert.equal(f.finishes.at(-1)?.status,'partial');assert.equal(f.stored.size,0);});
test('V310 revoked authorization prevents persistence',async()=>{const f=fixture();f.deny();await f.run();assert.equal(f.stored.size,0);assert.equal(f.finishes.at(-1)?.result.reason,'AUTHORIZATION_CHANGED');});
test('V310 changed pages prevent persistence in guarded SQL',async()=>{const f=fixture();f.changePages();await f.run();assert.equal(f.stored.size,0);assert.equal(f.finishes.at(-1)?.status,'partial');});
