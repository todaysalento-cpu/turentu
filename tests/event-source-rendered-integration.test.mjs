import test from 'node:test';
import assert from 'node:assert/strict';
import { estraiEventiFonteWeb } from '../services/eventi/sources/event-source-discovery.js';

const host = 'regione.puglia.it';
const base = `https://${host}`;
const a = `${base}/seguilestelle/#comune-8`;
const b = `${base}/calendario/#comune-7`;
const detail = `${base}/eventi/concerto`;
const shell = '<html><body><div id="app"></div><script src="/app.js"></script></body></html>';
const empty = '<html><body>Calendario culturale</body></html>';
function record(extra = {}) {
 return {'@type':'Event',name:'Concerto',startDate:'2099-12-20T21:00:00',url:detail,location:{name:'Teatro',address:{addressLocality:'Lecce'}},...extra};
}
function html(...records) {
 return `<html><body><script type="application/ld+json">${JSON.stringify(records)}</script></body></html>`;
}
async function run({urls=[a],pages={},rendered=html(record()),status='COMPLETED'}={}) {
 const calls=[];
 const result=await estraiEventiFonteWeb(host,urls,{
  network:()=>({async readPage(url){return pages[url] ?? (url===detail ? empty : shell);}}),
  dynamicEnqueue:{async inspect(input){calls.push(input.url);return {dynamic:true,status,score:85,reasons:[],jobId:'a'.repeat(64),html:rendered,apiCandidates:[]};}}
 });
 return {...result,calls};
}
const http = url => url.split('#')[0];

test('rendered JSON-LD becomes an event',async()=>{
 const r=await run();assert.equal(r.schede.length,1);assert.equal(r.schede[0].titolo,'Concerto');assert.equal(r.schede[0].provenienza,'RENDERED_HTML');assert.deepEqual(r.schede[0].fonti_estrazione,['RENDERED_HTML']);assert.ok(r.schede[0].pagine_origine.includes(a));assert.equal(r.pagine[0].rendering.eventi_renderizzati,1);
});
test('static event keeps static provenance',async()=>{
 const r=await run({pages:{[http(a)]:html(record()),[detail]:html(record())}});assert.equal(r.schede.length,1);assert.equal(r.schede[0].provenienza,'STATIC_HTML');assert.equal(r.calls.length,0);
});
test('mixed provenance and complementary cover survive merge',async()=>{
 const r=await run({urls:[a,b],pages:{[http(a)]:html(record())},rendered:html(record({image:`${base}/poster.jpg`}))});assert.equal(r.schede.length,1);const e=r.schede[0];assert.equal(e.provenienza,'MIXED');assert.deepEqual(e.fonti_estrazione,['STATIC_HTML','RENDERED_HTML']);assert.ok(e.pagine_origine.includes(a));assert.ok(e.pagine_origine.includes(b));assert.equal(e.immagine,`${base}/poster.jpg`);
});
test('different cities remain distinct',async()=>{
 const r=await run({rendered:html(record(),record({location:{name:'Teatro',address:{addressLocality:'Bari'}}}))});assert.equal(r.schede.length,2);
});
test('different venues remain distinct',async()=>{
 const r=await run({rendered:html(record(),record({location:{name:'Arena',address:{addressLocality:'Lecce'}}}))});assert.equal(r.schede.length,2);
});
test('different sessions remain distinct',async()=>{
 const r=await run({rendered:html(record(),record({startDate:'2099-12-20T23:00:00'}))});assert.equal(r.schede.length,2);
});
test('different URLs with same full location merge',async()=>{
 const r=await run({rendered:html(record(),record({url:`${base}/eventi/concerto-2` })),pages:{[`${base}/eventi/concerto-2`]:empty}});assert.equal(r.schede.length,1);
});
test('pending job produces no events',async()=>{
 const r=await run({status:'PENDING'});assert.equal(r.schede.length,0);assert.equal(r.pagine[0].rendering.stato,'PENDING');
});
test('blocked rendered document produces no events',async()=>{
 const r=await run({rendered:'<html><head><title>Access Denied</title></head><body>Blocked</body></html>'});assert.equal(r.schede.length,0);assert.equal(r.pagine[0].rendering.validazione_html,'BLOCKED_PAGE');
});
test('origin metadata removes query but preserves fragment',async()=>{
 const url=`${base}/seguilestelle/?city=lecce#comune-8`;const r=await run({urls:[url]});assert.equal(r.schede.length,1);assert.ok(r.schede[0].pagine_origine.includes(a));assert.ok(r.schede[0].pagine_origine.every(p=>!new URL(p).search));
});
