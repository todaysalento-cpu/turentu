import {blankPolicy,normalizePolicy} from '../services/google-api/api-guard-policy.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createGoogleApiGuard,createGeoapifyApiGuard,identifyGoogleApi,identifyGeoapifyApi,historicalGoogleScenario,withGoogleApiContext} from '../services/google-api/google-api-guard.service.js';
const env={
 GOOGLE_API_GUARD_MODE:'enforce',
 GOOGLE_API_GUARD_RATES_MICRO_EUR:JSON.stringify(Object.fromEntries(['distance_matrix','directions','geocoding','places_autocomplete','places_details','places_text_search','places_nearby_search'].map(k=>[k,10000]))),
 GOOGLE_API_GUARD_DAILY_MICRO_EUR:'100000',
 GOOGLE_API_GUARD_MONTHLY_MICRO_EUR:'200000',
 GOOGLE_API_GUARD_CALLER_MONTHLY_MICRO_EUR:'{"pixel-worker":50000}'
};
const matrix='https://maps.googleapis.com/maps/api/distancematrix/json?origins=a%7Cb&destinations=c%7Cd%7Ce';
const directions='https://maps.googleapis.com/maps/api/directions/json';
const places='https://places.googleapis.com/v1/places:searchNearby';
const day=new Date('2026-12-10T12:00:00Z');
// In-memory contract double for Redis. This does not execute Lua; real Redis
// concurrency must be verified in the target environment before deployment.
function fakeRedis(){
 const hashes=new Map();
 const hash=k=>{if(!hashes.has(k)) hashes.set(k,{});return hashes.get(k);};
 const increment=(o,k,n)=>o[k]=(o[k]??0)+n;
 return {isReady:true,hGetAll:async k=>({...hash(k)}),async eval(script,{keys,arguments:a}){
   if(script.includes('local totalDay')){
     const [cost,units,daily,monthly,cap]=a.slice(0,5).map(Number);
     const [api,source,caller]=a.slice(5,8); const metric=a[9];
     const d=hash(keys[0]),m=hash(keys[1]);m.first_observed_day??=Number(a[10]);
     const forced=a[11]??'',apiCap=Number(a[12]??0);
     const unitCap=Number(a[13]??-1);
     const reason=forced?forced:unitCap>=0&&(d['api:'+api+':reserved_units']??0)+units>unitCap?'DAILY_UNITS':(d[metric]??0)+cost>daily?'DAILY':(m[metric]??0)+cost>monthly?'MONTHLY':cap>0&&(m['caller:'+caller+':'+metric]??0)+cost>cap?'CALLER':apiCap>0&&(m['api:'+api+':'+metric]??0)+cost>apiCap?'API':'OK';
     for(const k of keys) {
       const h=hash(k);
       for(const p of ['', 'api:'+api+':','source:'+source+':','caller:'+caller+':']){
         if(reason==='OK'){increment(h,p+'authorized_requests',1);increment(h,p+'reserved_units',units);increment(h,p+metric,cost);}
         else {increment(h,p+'blocked',Number(a[14]??1));if(a[14]!==undefined)increment(h,p+'suppressed',Number(a[14]));}
       }
     }
     return reason;
   }
   for(const k of keys)for(const p of ['', 'api:'+a[0]+':','source:'+a[1]+':','caller:'+a[2]+':']) increment(hash(k),p+a[3],1);
   return 1;
 }};
}
function setup(overrides={}){
 const client=fakeRedis();
 let clock=day;
 let calls=0;
 const g=createGoogleApiGuard({env:{...env,...overrides},getRedis:async()=>client,now:()=>clock});
 const transport=async (u,opts)=>{calls++;assert.equal(opts.redirect,'error');return {ok:true,status:200};};
 return {g,transport,calls:()=>calls,client,date:d=>clock=d};
}
test('matrix counts origin × destination, not HTTP requests',()=>{
 assert.deepEqual(identifyGoogleApi(matrix),{api:'distance_matrix',units:6});
 assert.equal(identifyGoogleApi(places).api,'places_nearby_search');
 assert.equal(identifyGoogleApi('https://places.googleapis.com/v1/places/foo').api,'places_details');
 assert.throws(()=>identifyGoogleApi('https://maps.googleapis.com.evil.example/maps/api/directions/json'),/UNCLASSIFIED/);
 assert.throws(()=>identifyGoogleApi('https://maps.googleapis.com/maps/api/distancematrix/json?origins=a'),/MATRIX_INVALID/);
});
test('atomic reservation contract: two concurrent attempts share the daily limit',async()=>{
 const x=setup();
 const results=await Promise.allSettled([x.g.request('ncc',x.transport,matrix),x.g.request('pixel',x.transport,matrix)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(x.calls(),1);
 const r=await x.g.report();
 assert.equal(r.day.authorized_requests,1);assert.equal(r.day.reserved_units,6);
 assert.equal(r.day.blocked,1);assert.equal(r.day.http_ok,1);assert.equal(r.reservedEur,.06);assert.equal(r.observedDays,1);assert.equal(r.projectionEur,1.86);
});
test('worker caller attribution and cap',async()=>{
 const x=setup();
 await withGoogleApiContext('pixel-worker',()=>x.g.request('maps',x.transport,directions));
 await assert.rejects(withGoogleApiContext('pixel-worker',()=>x.g.request('ncc',x.transport,matrix)),/LIMIT_CALLER/);
 const r=await x.g.report();
 assert.equal(r.month['caller:pixel-worker:reserved_units'],1);
 assert.equal(r.month['source:maps:authorized_requests'],1);
 assert.equal(x.calls(),1);
});
test('monthly cap across two days',async()=>{
 const x=setup({GOOGLE_API_GUARD_MONTHLY_MICRO_EUR:'100000'});
 await x.g.request('ncc',x.transport,matrix);
 x.date(new Date('2026-12-11T12:00:00Z'));
 await assert.rejects(x.g.request('ncc',x.transport,matrix),/LIMIT_MONTHLY/);
 assert.equal(x.calls(),1);
});
test('missing config, missing Redis and failing reservation never send HTTP',async()=>{
 const x=setup({GOOGLE_API_GUARD_MODE:''});
 await assert.rejects(x.g.request('ncc',x.transport,matrix),/DISABLED/);
 assert.equal(x.calls(),0);
 const y=setup();y.client.isReady=false;
 await assert.rejects(y.g.request('ncc',y.transport,matrix),/REDIS_UNAVAILABLE/);
 assert.equal(y.calls(),0);
 y.client.isReady=true;y.client.eval=async()=>{throw new Error('test');};
 await assert.rejects(y.g.request('ncc',y.transport,matrix),/RESERVATION_FAILED/);
 assert.equal(y.calls(),0);
});
test('failed transport remains conservatively reserved and does not expose URL',async()=>{
 const x=setup();
 await assert.rejects(x.g.request('ncc',async()=>{throw new Error('secret');},matrix),/GOOGLE_GUARD_TRANSPORT_ERROR/);
 const r=await x.g.report();
 assert.equal(r.month.reserved_units,6);assert.equal(r.month.transport_error,1);
});
test('HTTP error stays reserved',async()=>{
 const x=setup();
 const response=await x.g.request('ncc',async()=>({ok:false,status:403}),directions);
 assert.equal(response.status,403);
 assert.equal((await x.g.report()).day.http_error,1);
});
test('abort before reservation does not contact transport',async()=>{
 const x=setup();const c=new AbortController();c.abort();
 await assert.rejects(x.g.request('ncc',x.transport,matrix,{signal:c.signal}),/ABORTED/);
 assert.equal(x.calls(),0);
});

const geoEnv={GEOAPIFY_API_GUARD_MODE:'enforce',GEOAPIFY_DAILY_CREDIT_LIMIT:'12',
  GEOAPIFY_API_GUARD_MONTHLY_CREDITS:'20',GEOAPIFY_API_GUARD_MONTHLY_PLAN_MICRO_EUR:'0'};
const routing='https://api.geoapify.com/v1/routing?mode=drive&waypoints=40,18%7C41,17';
const autocomplete='https://api.geoapify.com/v1/geocode/autocomplete';
test('Geoapify counts 10 conservative route credits and one autocomplete credit',async()=>{
 const client=fakeRedis();let calls=0;
 const g=createGeoapifyApiGuard({env:geoEnv,getRedis:async()=>client,now:()=>day});
 const transport=async()=>{calls++;return {ok:true};};
 assert.deepEqual(identifyGeoapifyApi(routing),{api:'route',units:10});
 assert.throws(()=>identifyGeoapifyApi('https://api.geoapify.com/v1/routing?mode=drive&waypoints=a'),/UNSUPPORTED/);
 await g.request('geo-distance-fallback',transport,routing);
 await g.request('geo-search-fallback',transport,autocomplete);
 await assert.rejects(g.request('geo-distance-fallback',transport,routing),/LIMIT_DAILY/);
 const r=await g.report();
 assert.equal(r.reservedCredits,11);
 assert.equal(r.month['api:route:reserved_credits'],10);
 assert.equal(r.monthlyPlanEur,0);assert.equal(calls,2);
});
test('Google budget denial does not consume independent Geoapify budget',async()=>{
 const client=fakeRedis();
 const google=createGoogleApiGuard({env:{...env,GOOGLE_API_GUARD_MODE:'disabled'},getRedis:async()=>client,now:()=>day});
 const geo=createGeoapifyApiGuard({env:geoEnv,getRedis:async()=>client,now:()=>day});
 const transport=async()=>({ok:true});
 await assert.rejects(google.request('ncc',transport,matrix),/DISABLED/);
 await geo.request('geo-search-fallback',transport,autocomplete);
 assert.equal((await geo.report()).reservedCredits,1);
 assert.equal((await google.report()).reservedEur,0);
});
test('Geoapify fails closed without monthly credit cap',async()=>{
 const g=createGeoapifyApiGuard({env:{...geoEnv,GEOAPIFY_API_GUARD_MONTHLY_CREDITS:''},getRedis:async()=>fakeRedis()});
 await assert.rejects(g.request('geo',()=>{throw new Error('must not send');},autocomplete),/CONFIG_INVALID/);
});

test('historical four-SKU estimate reproduces the billing support total',()=>{
 const month={'api:distance_matrix:reserved_units':51369,'api:directions:reserved_units':26926,
  'api:places_text_search:reserved_units':6616,'api:places_nearby_search:reserved_units':6012};
 const r=historicalGoogleScenario(month,30,30);
 assert.equal(r.estimatedEur,337.30);assert.equal(r.projectionEur,337.30);
 assert.equal(historicalGoogleScenario({'api:distance_matrix:reserved_units':9999},1,30).estimatedEur,0);
});

function dynamicPolicy(){
 const p=blankPolicy();
 p.google.enabled=true;p.google.dailyMicroEur=100000;p.google.monthlyMicroEur=200000;
 p.google.apiEnabled.directions=true;p.google.rates.directions=10000;
 p.google.apiCaps.directions=20000;p.google.blockedGroups=[];
 return normalizePolicy(p);
}
test('V4 changes policy on next request, disables provider and enforces per-API cap',async()=>{
 const client=fakeRedis();let calls=0;
 let snapshot={revision:'1',policy:dynamicPolicy()};
 const g=createGoogleApiGuard({getRedis:async()=>client,getPolicy:async()=>snapshot,now:()=>day});
 const transport=async()=>{calls++;return {ok:true};};
 await g.request('maps',transport,directions);await g.request('maps',transport,directions);
 await assert.rejects(g.request('maps',transport,directions),/LIMIT_API/);
 snapshot={revision:'2',policy:{...snapshot.policy,google:{...snapshot.policy.google,enabled:false}}};
 await assert.rejects(g.request('maps',transport,directions),/LIMIT_DISABLED/);
 assert.equal(calls,2);assert.equal((await g.report()).month.blocked,2);
});
test('V4 blocks module group, unavailable policy and changed revision before transport',async()=>{
 const client=fakeRedis();let calls=0;
 const p=dynamicPolicy();p.google.blockedGroups=['ncc'];
 const transport=async()=>{calls++;return {ok:true};};
 const blocked=createGoogleApiGuard({getRedis:async()=>client,getPolicy:async()=>({revision:'1',policy:p}),now:()=>day});
 await assert.rejects(withGoogleApiContext('pixel-worker',()=>blocked.request('ncc-routing-matrix',transport,directions)),/MODULE_DISABLED/);
 const missing=createGoogleApiGuard({env,getRedis:async()=>client,getPolicy:async()=>null,now:()=>day});
 await assert.rejects(missing.request('maps',transport,directions),/POLICY_UNAVAILABLE/);
 let revision=0;
 const changed=createGoogleApiGuard({getRedis:async()=>client,getPolicy:async()=>({revision:String(++revision),policy:dynamicPolicy()}),now:()=>day});
 await assert.rejects(changed.request('maps',transport,directions),/POLICY_CHANGED/);
 assert.equal(calls,0);assert.equal((await changed.report()).month.policy_abort,1);
});

test('V5 daily elements cap applies in legacy env mode, across sources and resets next day',async()=>{
 const x=setup({GOOGLE_API_GUARD_DAILY_MICRO_EUR:'10000000',GOOGLE_API_GUARD_MONTHLY_MICRO_EUR:'20000000'});
 const big='https://maps.googleapis.com/maps/api/distancematrix/json?origins='+Array(20).fill('a').join('%7C')+'&destinations='+Array(16).fill('b').join('%7C');
 await x.g.request('ncc',x.transport,big);
 await assert.rejects(x.g.request('pixel',x.transport,matrix),/LIMIT_DAILY_UNITS/);
 await x.g.request('pixel',x.transport,'https://maps.googleapis.com/maps/api/distancematrix/json?origins=a&destinations=b%7Cc');
 assert.equal((await x.g.report()).day['api:distance_matrix:reserved_units'],322);
 await x.g.request('route',x.transport,directions);
 x.date(new Date('2026-12-11T12:00:00Z'));
 await x.g.request('ncc',x.transport,matrix);
 const r=await x.g.report();assert.equal(r.day['api:distance_matrix:reserved_units'],6);
 assert.equal(r.month['api:distance_matrix:reserved_units'],328);
 assert.equal(r.dailyUnitCaps.distance_matrix,322);
 assert.equal(x.calls(),4);
});
test('V5 admin lowers daily unit cap, zero blocks; changing policy preserves existing reservations',async()=>{
 const p=blankPolicy();
 Object.assign(p.google,{enabled:true,dailyMicroEur:1000000,monthlyMicroEur:20000000,blockedGroups:[]});
 p.google.apiEnabled.directions=true;p.google.rates.directions=10000;
 p.google.dailyUnitCaps.directions=2;
 let revision='1',count=0;
 const g=createGoogleApiGuard({getRedis:async()=>client,now:()=>day,getPolicy:async()=>({revision,policy:p})});
 const client=fakeRedis();const tx=async()=>{count++;return {ok:true};};
 await g.request('first',tx,directions);await g.request('second',tx,directions);
 await assert.rejects(g.request('third',tx,directions),/LIMIT_DAILY_UNITS/);
 p.google.dailyUnitCaps.directions=0;revision='2';
 await assert.rejects(g.request('first',tx,directions),/LIMIT_DAILY_UNITS/);
 assert.equal((await g.report()).day['api:directions:reserved_units'],2);
 assert.equal(count,2);
});

test('Pixel cycle: repeated policy denial is aggregated, new tick reads fresh policy',async()=>{
 const client=fakeRedis();let reads=0,sent=0,reserves=0;
 const evalOriginal=client.eval.bind(client);
 client.eval=async(...a)=>{if(a[0].includes('local totalDay'))reserves++;return evalOriginal(...a);};
 const p=blankPolicy();
 const g=createGoogleApiGuard({getRedis:async()=>client,now:()=>day,getPolicy:async()=>({revision:String(1),policy:(reads++,p)})});
 const send=async()=>{sent++;return {ok:true};};
 await withGoogleApiContext('pixel-worker',async()=>{
   for(let i=0;i<128;i++)await assert.rejects(g.request('maps',send,directions),/LIMIT_DISABLED/);
   assert.equal(reads,1);assert.equal(reserves,1);
 });
 assert.equal(reserves,2);assert.equal(sent,0);
 const r=await g.report();
 assert.equal(r.day.blocked,128);assert.equal(r.day.suppressed,127);
 assert.equal(r.day['caller:pixel-worker:blocked'],128);
 assert.equal(r.day['source:maps:suppressed'],127);
 assert.equal(r.day['api:directions:suppressed'],127);
 await withGoogleApiContext('pixel-worker',()=>assert.rejects(g.request('maps',send,directions),/LIMIT_DISABLED/));
 assert.equal(reserves,3);
 assert.equal((await g.report()).day.blocked,129);
});
test('Pixel denial is scoped by source/API/provider and does not memoize normal callers',async()=>{
 const client=fakeRedis();let reads=0;
 const p=blankPolicy();const g=createGoogleApiGuard({getRedis:async()=>client,getPolicy:async()=>({revision:'1',policy:(reads++,p)}),now:()=>day});
 const geo=createGeoapifyApiGuard({getRedis:async()=>fakeRedis(),getPolicy:async()=>({revision:'1',policy:(reads++,p)}),now:()=>day});
 const send=async()=>{throw Error('must never send');};
 await withGoogleApiContext('pixel-worker',async()=>{
   await assert.rejects(g.request('maps',send,directions),/LIMIT_DISABLED/);
   await assert.rejects(g.request('maps',send,matrix),/LIMIT_DISABLED/);
   await assert.rejects(g.request('other',send,directions),/LIMIT_DISABLED/);
   await assert.rejects(g.request('maps',send,directions),/LIMIT_DISABLED/);
   await withGoogleApiContext('mobile',()=>assert.rejects(g.request('maps',send,directions),/LIMIT_DISABLED/));
   await assert.rejects(geo.request('maps',send,'https://api.geoapify.com/v1/routing?mode=drive&waypoints=a%7Cb'),/GEOAPIFY_GUARD_LIMIT_DISABLED/);
 });
 assert.equal(reads,5);const r=await g.report();
 assert.equal(r.day.blocked,5);assert.equal(r.day.suppressed,1);
});
test('Pixel policy denial expires after tick; enabled requests retain original authorization',async()=>{
 const client=fakeRedis();let p=blankPolicy(),revision='1',sent=0;
 const g=createGoogleApiGuard({getRedis:async()=>client,getPolicy:async()=>({revision,policy:p}),now:()=>day});
 const send=async()=>{sent++;return {ok:true};};
 await withGoogleApiContext('pixel-worker',async()=>{
   await assert.rejects(g.request('maps',send,directions),/LIMIT_DISABLED/);
   p=dynamicPolicy();p.google.blockedGroups=[];revision='2';
   await assert.rejects(g.request('maps',send,directions),/LIMIT_DISABLED/);
 });
 await withGoogleApiContext('pixel-worker',()=>g.request('maps',send,directions));
 assert.equal(sent,1);
});
test('Pixel daily units denial is not sticky: smaller matrix remains eligible',async()=>{
 const client=fakeRedis();const p=dynamicPolicy();p.google.blockedGroups=[];
 p.google.apiEnabled.distance_matrix=true;p.google.rates.distance_matrix=10000;
 p.google.dailyUnitCaps.distance_matrix=2;
 let sent=0;
 const g=createGoogleApiGuard({getRedis:async()=>client,getPolicy:async()=>({revision:'1',policy:p}),now:()=>day});
 const send=async()=>{sent++;return {ok:true};};
 await withGoogleApiContext('pixel-worker',async()=>{
   await assert.rejects(g.request('maps',send,matrix),/LIMIT_DAILY_UNITS/);
   await g.request('maps',send,'https://maps.googleapis.com/maps/api/distancematrix/json?origins=a&destinations=b');
 });
 assert.equal(sent,1);const r=await g.report();
 assert.equal(r.day.blocked,1);assert.equal(r.day.suppressed??0,0);
});
test('Pixel cycle flushes blocked attempts even when worker throws',async()=>{
 const client=fakeRedis();const p=blankPolicy();
 const g=createGoogleApiGuard({getRedis:async()=>client,getPolicy:async()=>({revision:'1',policy:p}),now:()=>day});
 const send=async()=>{throw Error('must never send');};
 await assert.rejects(withGoogleApiContext('pixel-worker',async()=>{
   for(let i=0;i<3;i++)await assert.rejects(g.request('maps',send,directions),/LIMIT_DISABLED/);
   throw Error('worker fixture');
 }),/worker fixture/);
 const r=await g.report();assert.equal(r.day.blocked,3);assert.equal(r.day.suppressed,2);
});
