import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createGoogleApiGuard,createGeoapifyApiGuard} from '../services/google-api/google-api-guard.service.js';

const url=process.env.TURENTU_API_GUARD_TEST_REDIS_URL;
test('real local Redis atomic concurrency: Google and Geoapify', {skip:!url}, async()=>{
  const parsed=new URL(url);
  assert.equal(parsed.protocol,'redis:');
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname),'Only local Redis allowed');
  const {createClient}=await import('redis');
  const client=createClient({url,socket:{connectTimeout:2000,reconnectStrategy:false}});
  client.on('error',()=>{});
  await client.connect();
  const stamp=new Date('2026-12-10T12:00:00Z');
  const prefix='turentu:test:api-guard:'+randomUUID()+':{ledger}';
  const googlePrefix=prefix+':google', geoPrefix=prefix+':geo';
  const rates=Object.fromEntries(['distance_matrix','directions','geocoding','places_autocomplete','places_details','places_text_search','places_nearby_search'].map(k=>[k,10000]));
  const common={getRedis:async()=>client,now:()=>stamp};
  const google=createGoogleApiGuard({...common,namespace:googlePrefix,env:{
    GOOGLE_API_GUARD_MODE:'enforce',GOOGLE_API_GUARD_RATES_MICRO_EUR:JSON.stringify(rates),
    GOOGLE_API_GUARD_DAILY_MICRO_EUR:'100000',GOOGLE_API_GUARD_MONTHLY_MICRO_EUR:'100000'}});
  const geo=createGeoapifyApiGuard({...common,namespace:geoPrefix,env:{
    GEOAPIFY_API_GUARD_MODE:'enforce',GEOAPIFY_DAILY_CREDIT_LIMIT:'10',GEOAPIFY_API_GUARD_MONTHLY_CREDITS:'20'}});
  let http=0;
  const transport=async()=>{http++;return {ok:true,status:200};};
  try {
    const g=await Promise.allSettled(Array.from({length:20},()=>google.request('test',transport,'https://maps.googleapis.com/maps/api/directions/json')));
    assert.equal(g.filter(x=>x.status==='fulfilled').length,10);
    assert.equal((await google.report()).day.blocked,10);
    assert.equal((await google.report()).day.reserved_micro_eur,100000);
    const a=await Promise.allSettled(Array.from({length:8},()=>geo.request('test',transport,'https://api.geoapify.com/v1/routing?mode=drive&waypoints=a%7Cb')));
    assert.equal(a.filter(x=>x.status==='fulfilled').length,1);
    assert.equal((await geo.report()).reservedCredits,10);
    assert.equal((await geo.report()).day.blocked,7);
    assert.equal(http,11);
  } finally {
    await client.del([googlePrefix+':day:2026-12-10',googlePrefix+':month:2026-12',
      geoPrefix+':day:2026-12-10',geoPrefix+':month:2026-12']);
    await client.quit();
  }
});

test('real local Redis V4: API sublimit and live provider switch', {skip:!url}, async()=>{
  const parsed=new URL(url);
  assert.equal(parsed.protocol,'redis:');
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname),'Only local Redis allowed');
  const {createClient}=await import('redis');
  const {blankPolicy}=await import('../services/google-api/api-guard-policy.js');
  const client=createClient({url,socket:{connectTimeout:2000,reconnectStrategy:false}});
  client.on('error',()=>{});
  await client.connect();
  const stamp=new Date('2026-12-10T12:00:00Z');
  const prefix='turentu:test:v4:'+randomUUID()+':{ledger}';
  const p=blankPolicy();
  Object.assign(p.google,{enabled:true,dailyMicroEur:100000,monthlyMicroEur:200000,blockedGroups:[]});
  p.google.apiEnabled.directions=true;p.google.rates.directions=10000;p.google.apiCaps.directions=20000;
  let revision='1';let sent=0;
  const g=createGoogleApiGuard({namespace:prefix,getRedis:async()=>client,now:()=>stamp,getPolicy:async()=>({revision,policy:p})});
  const transport=async()=>{sent++;return {ok:true,status:200};};
  const u='https://maps.googleapis.com/maps/api/directions/json';
  try {
    const results=await Promise.allSettled(Array.from({length:6},()=>g.request('test',transport,u)));
    assert.equal(results.filter(x=>x.status==='fulfilled').length,2);
    p.google.enabled=false;revision='2';
    await assert.rejects(g.request('test',transport,u),/LIMIT_DISABLED/);
    const r=await g.report();
    assert.equal(r.day.blocked,5);assert.equal(r.day.reserved_micro_eur,20000);
    assert.equal(r.mode,'disabled');assert.equal(sent,2);
  } finally{
    await client.del([prefix+':day:2026-12-10',prefix+':month:2026-12']);
    await client.quit();
  }
});

test('real local Redis V5: daily unit limit measured in matrix elements under concurrency', {skip:!url}, async()=>{
  const parsed=new URL(url);
  assert.equal(parsed.protocol,'redis:');
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname),'Only local Redis allowed');
  const {createClient}=await import('redis');
  const {blankPolicy}=await import('../services/google-api/api-guard-policy.js');
  const client=createClient({url,socket:{connectTimeout:2000,reconnectStrategy:false}});
  client.on('error',()=>{});
  await client.connect();
  let stamp=new Date('2026-12-10T12:00:00Z');
  const prefix='turentu:test:v5:'+randomUUID()+':{ledger}';
  const p=blankPolicy();
  Object.assign(p.google,{enabled:true,dailyMicroEur:1000000,monthlyMicroEur:20000000,blockedGroups:[]});
  p.google.apiEnabled.distance_matrix=true;p.google.rates.distance_matrix=100;
  p.google.dailyUnitCaps.distance_matrix=10;
  const g=createGoogleApiGuard({namespace:prefix,getRedis:async()=>client,now:()=>stamp,getPolicy:async()=>({revision:'1',policy:p})});
  let sent=0;
  const transport=async()=>{sent++;return {ok:true,status:200};};
  const u='https://maps.googleapis.com/maps/api/distancematrix/json?origins=a%7Cb&destinations=c%7Cd';
  try {
    const results=await Promise.allSettled(Array.from({length:20},(_,i)=>g.request('test'+i,transport,u)));
    assert.equal(results.filter(x=>x.status==='fulfilled').length,2);
    assert.ok(results.filter(x=>x.status==='rejected').every(x=>x.reason.code==='GOOGLE_GUARD_LIMIT_DAILY_UNITS'));
    assert.equal((await g.report()).day['api:distance_matrix:reserved_units'],8);
    assert.equal(sent,2);
    stamp=new Date('2026-12-11T12:00:00Z');
    await g.request('test',transport,u);
    assert.equal((await g.report()).month['api:distance_matrix:reserved_units'],12);
    assert.equal((await g.report()).day['api:distance_matrix:reserved_units'],4);
  } finally{
    await client.del([prefix+':day:2026-12-10',prefix+':day:2026-12-11',prefix+':month:2026-12']);
    await client.quit();
  }
});

test('real local Redis V5B: public mobile endpoint atomic shared rate throttle', {skip:!url}, async()=>{
  const parsed=new URL(url);
  assert.equal(parsed.protocol,'redis:');
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname),'Only local Redis allowed');
  const {createClient}=await import('redis');
  const {createMobileGeoRateLimiter}=await import('../services/google-api/mobile-geo-handler.js');
  const client=createClient({url,socket:{connectTimeout:2000,reconnectStrategy:false}});
  client.on('error',()=>{});
  await client.connect();
  const key='turentu:test:v5b:'+randomUUID()+':rate';
  const limit=createMobileGeoRateLimiter(async()=>client,{key});
  try {
    const results=await Promise.all(Array.from({length:80},()=>limit()));
    assert.equal(results.filter(Boolean).length,60);
    assert.ok(await client.pTTL(key)>0);
  } finally{
    await client.del(key);
    await client.quit();
  }
});

test('real local Redis V6: Pixel policy denial batch preserves accounting', {skip:!url}, async()=>{
  const parsed=new URL(url);
  assert.equal(parsed.protocol,'redis:');
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname),'Only local Redis allowed');
  const {createClient}=await import('redis');
  const {blankPolicy}=await import('../services/google-api/api-guard-policy.js');
  const {withGoogleApiContext}=await import('../services/google-api/google-api-guard.service.js');
  const client=createClient({url,socket:{connectTimeout:2000,reconnectStrategy:false}});
  client.on('error',()=>{});
  await client.connect();
  const prefix='turentu:test:v6:'+randomUUID()+':{ledger}';
  const p=blankPolicy();
  let reads=0,sent=0;
  const g=createGoogleApiGuard({namespace:prefix,getRedis:async()=>client,
    now:()=>new Date('2026-12-10T12:00:00Z'),getPolicy:async()=>({revision:'1',policy:(reads++,p)})});
  const send=async()=>{sent++;return {ok:true};};
  const u='https://maps.googleapis.com/maps/api/directions/json';
  try {
    await withGoogleApiContext('pixel-worker',async()=>{
      await assert.rejects(g.request('maps',send,u),/LIMIT_DISABLED/);
      const results=await Promise.allSettled(Array.from({length:127},()=>g.request('maps',send,u)));
      assert.ok(results.every(x=>x.status==='rejected'&&x.reason.code==='GOOGLE_GUARD_LIMIT_DISABLED'));
      assert.equal(reads,1);
    });
    const r=await g.report();
    for(const period of [r.day,r.month]){
      assert.equal(period.blocked,128);assert.equal(period.suppressed,127);
      assert.equal(period['caller:pixel-worker:blocked'],128);
      assert.equal(period['api:directions:suppressed'],127);
      assert.equal(period.authorized_requests??0,0);
      assert.equal(period.reserved_micro_eur??0,0);
    }
    assert.equal(sent,0);
  } finally {
    await client.del([prefix+':day:2026-12-10',prefix+':month:2026-12']);
    await client.quit();
  }
});
