import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
test('cold routing: rate-limited fallback waits then returns real distance, once', async ()=>{
 let reservations=0,providerCalls=0,settlements=0;
 mock.module('../../redis.js',{namedExports:{ensureRedisReady:async()=>{},redisClient:{isReady:true,eval:async(lua,args)=>{
  if(args.keys.length===2 && args.keys[1].includes(':hold:')){settlements++;return 1}
  reservations++;return reservations===1?-2:1;
 }}}});
 const {createDistanceGeo}=await import('./geo-distance.service.js');
 const run=createDistanceGeo({guardFetch:(_source,transport,input,init)=>transport(input,init),geoGuardFetch:(_source,transport,input,init)=>transport(input,init),env:{GOOGLE_MAPS_API_KEY:'fake',GEOAPIFY_API_KEY:'fake2',GEO_FALLBACK_ENABLED:'true'},fetchImpl:async url=>{
  if(url.hostname==='maps.googleapis.com')return {ok:true,status:200,json:async()=>({status:'REQUEST_DENIED'})};
  providerCalls++;return {ok:true,status:200,json:async()=>({features:[{geometry:{type:'LineString'},properties:{distance:58098,time:2950}}]})};
 }});
 const x=await run({lat:39.9028,lon:18.365},{lat:40.35,lon:18.17});
 assert.equal(x.provider,'geoapify');assert.equal(x.distanzaKm,58.098);assert.equal(reservations,2);assert.equal(providerCalls,1);assert.equal(settlements,1);
});
