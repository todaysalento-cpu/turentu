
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
 const impl=async(url,params)=>{requests++;assert.equal(url.hostname,'api.oag.com');assert.equal(url.searchParams.get('ArrivalAirport'),'BDS');assert.equal(url.searchParams.get('Limit'),'100');assert.equal(params.headers['Subscription-Key'],'fake-for-tests');return new Response(JSON.stringify({data:[fixture]}),{status:200});};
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
