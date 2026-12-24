
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createFlightsRouter } from '../../routes/flights.routes.js';

const env={FLIGHT_GATEWAY_ENABLED:'true',OAG_API_KEY:'fake-for-tests'};
const fixture={carrier:{iata:'AZ'},flightNumber:1620,
  departure:{airport:{iata:'FCO'},date:{local:'2026-12-25',utc:'2026-12-25'},time:{local:'06:00',utc:'05:00'}},
  arrival:{airport:{iata:'BDS'},date:{local:'2026-12-25',utc:'2026-12-25'},time:{local:'07:30',utc:'06:30'}},elapsedTime:90};
async function serve(t,options,fn){
 const app=express();app.use(express.json());app.use('/api/flights',createFlightsRouter(options));
 const srv=app.listen(0,'127.0.0.1');await new Promise((ok,fail)=>{srv.once('listening',ok);srv.once('error',fail);});
 try{await fn('http://127.0.0.1:'+srv.address().port+'/api/flights');}
 finally{await new Promise(ok=>srv.close(ok));}
}
test('Flight Gateway spento o chiave assente: manuale disponibile, nessuna chiamata',async t=>{
 for(const example of [{},{FLIGHT_GATEWAY_ENABLED:'true'}]) await serve(t,{env:example,redis:null,fetchImpl:()=>{throw Error('Network disabled');}},async root=>{
  const airports=await(await fetch(root+'/airports')).json();assert.equal(airports.available,false);assert.equal(airports.manualEntryAvailable,true);
  assert.deepEqual(airports.airports.map(a=>a.iata),['BDS','BRI']);
  const search=await(await fetch(root+'/search?airport=BDS&direction=arrivals&date=2026-12-25')).json();assert.equal(search.available,false);assert.equal(search.manualEntryAvailable,true);
 });
});
test('ricerca volo BDS tramite router effettivo, provider e Redis simulati',async t=>{
 let requests=0,allowed=true;
 const impl=async(url,params)=>{requests++;assert.equal(url.hostname,'api.oag.com');assert.equal(url.searchParams.get('ArrivalAirport'),'BDS');assert.equal(url.searchParams.get('Limit'),'10');assert.equal(params.headers['Subscription-Key'],'fake-for-tests');return new Response(JSON.stringify({data:[fixture]}),{status:200});};
 await serve(t,{env,redis:{isReady:true,eval:async()=>allowed?1:-1},fetchImpl:impl},async root=>{
  const url=root+'/search?airport=BDS&direction=arrivals&date=2026-12-25';
  const data=await(await fetch(url)).json();assert.equal(data.available,true);assert.equal(data.flights[0].flightNumber,'AZ1620');
  allowed=false;const fail=await fetch(url);assert.equal(fail.status,503);assert.equal((await fail.json()).manualEntryAvailable,true);assert.equal(requests,1);
  const invalid=await fetch(root+'/search?airport=BDS&direction=arrivals&date=bad');assert.equal(invalid.status,400);assert.equal(requests,1);
 });
});
test('orario transfer arrivo e partenza, buffer e durata, nessun invio al provider',async t=>{
 await serve(t,{env:{},redis:null,fetchImpl:()=>{throw Error('Network disabled');}},async root=>{
  const flight={arrival:{scheduledUtc:'2026-12-25T06:30:00Z'},departure:{scheduledUtc:'2026-12-25T08:00:00Z'}};
  const calc=async(direction,routeDurationMinutes)=>await(await fetch(root+'/transfer-time',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({flight,direction,routeDurationMinutes})})).json();
  assert.equal((await calc('arrivals',null)).suggestedPickupUtc,'2026-12-25T07:00:00.000Z');
  assert.equal((await calc('departures',60)).suggestedPickupUtc,'2026-12-25T05:30:00.000Z');
  assert.equal((await calc('departures',null)).routeDurationRequired,true);
 });
});

test('OAG 429 Retry-After: safe quota diagnostic, no retry while open',async t=>{
 let requests=0,budgetChecks=0;
 const impl=async()=>{requests++;return new Response(JSON.stringify({message:'Out of call volume quota. Subscription-Key fake-for-tests'}),{status:429,headers:{'Retry-After':'3600','Content-Type':'application/json'}})};
 await serve(t,{env,redis:{isReady:true,eval:async()=>{budgetChecks++;return 1}},fetchImpl:impl},async root=>{
  const url=root+'/search?airport=BDS&direction=arrivals&date=2026-12-25';
  const first=await fetch(url);assert.equal(first.status,503);assert.equal(first.headers.get('retry-after'),'3600');const body=await first.json();assert.equal(body.reason,'FLIGHT_RETRY_LATER');assert.equal(body.retryAfterSeconds,3600);assert.equal(body.manualEntryAvailable,true);assert.doesNotMatch(JSON.stringify(body),/fake-for-tests|Subscription-Key/);
  const second=await fetch(url);assert.equal(second.status,503);const other=await second.json();assert.ok(other.retryAfterSeconds>=3599);assert.equal(requests,1);assert.equal(budgetChecks,1);
 });
});
test('shared Redis provider cooldown survives a new gateway instance without another budget charge',async t=>{
 let requests=0,budget=0,ttl=0,reason=null;
 const redis={isReady:true,pTTL:async()=>ttl||-2,get:async()=>reason,eval:async(script,{arguments:args})=>{if(script.startsWith('local old=')){ttl=Number(args[0]);reason=args[1];return 1;}budget++;return 1;}};
 const impl=async()=>{requests++;return new Response('Rate limit is exceeded',{status:429,headers:{'Retry-After':'300'}})};
 await serve(t,{env,redis,fetchImpl:impl},async root=>{const r=await fetch(root+'/search?airport=BDS&direction=arrivals&date=2026-12-25');assert.equal(r.status,503);assert.equal((await r.json()).retryAfterSeconds,300)});
 await serve(t,{env,redis,fetchImpl:impl},async root=>{const r=await fetch(root+'/search?airport=BRI&direction=departures&date=2026-12-25');assert.equal(r.status,503);assert.equal((await r.json()).retryAfterSeconds,300);});
 assert.equal(requests,1);assert.equal(budget,1);assert.equal(reason,'OAG_RATE_LIMIT');
});
test('400 provider does not retry and keeps manual entry',async t=>{
 let calls=0;const impl=async()=>{calls++;return new Response('Invalid Limit field, max=10. private example.',{status:400})};
 await serve(t,{env,redis:{isReady:true,eval:async()=>1},fetchImpl:impl},async root=>{const r=await fetch(root+'/search?airport=BDS&direction=arrivals&date=2026-12-25');assert.equal(r.status,503);const b=await r.json();assert.equal(b.manualEntryAvailable,true);assert.doesNotMatch(JSON.stringify(b),/private example/);});
 assert.equal(calls,1);
});

test('budget daily and monthly denial returns UTC reset, no OAG call',async t=>{
 let requests=0, denied=-1;
 await serve(t,{env,redis:{isReady:true,eval:async()=>denied},fetchImpl:async()=>{requests++;throw Error('must not call OAG');}},async root=>{
  const url=root+'/search?airport=BDS&direction=arrivals&date=2026-12-25';
  for(const [result,reason,limit] of [[-1,'FLIGHT_DAILY_LIMIT',86400],[-2,'FLIGHT_MONTHLY_LIMIT',31*86400],[-3,'FLIGHT_RATE_LIMIT',1]]){
   denied=result;const r=await fetch(url);assert.equal(r.status,503);const body=await r.json();assert.equal(body.reason,reason);assert.ok(body.retryAfterSeconds>0&&body.retryAfterSeconds<=limit);assert.equal(r.headers.get('Retry-After'),String(body.retryAfterSeconds));assert.equal(body.manualEntryAvailable,true);
  }
  assert.equal(requests,0);
 });
});
