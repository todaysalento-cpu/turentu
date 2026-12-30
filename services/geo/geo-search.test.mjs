import test from 'node:test';
import assert from 'node:assert/strict';
import {createSearchGeo} from './geo-search.service.js';

function setup(http, budget=1, enabled=true) {
  const cache = new Map();
  let calls=0;
  const service=createSearchGeo({
    google:async()=>{
      if(http===200) return [{place_id:'google',description:'Tricase'}];
      throw Object.assign(new Error(),{http,code:http===0?'GOOGLE_KEY_MISSING':http===999?'GOOGLE_GUARD_LIMIT_MONTHLY':undefined});
    },
    redisClient:{
      isReady:true, eval:async()=>budget,
      set:async(k,v,o)=>{assert.equal(o.EX,900);cache.set(k,v)},
      get:async k=>cache.get(k)
    },
    ensureRedisReady:async()=>{},
    geoGuardFetch: (_source, transport, input, init) => transport(input, init),
    env:{GEO_FALLBACK_ENABLED:String(enabled),GEOAPIFY_API_KEY:'test'},
    fetchImpl:async()=>{
      calls++;
      return {ok:true,json:async()=>({results:[
        {lat:39.93,lon:18.35,city:'Tricase',formatted:'Tricase, LE',result_type:'city'},
        {lat:40,lon:18,formatted:'Via Roma',result_type:'street'}
      ]})};
    }
  });
  return {service,calls:()=>calls};
}
const input={text:'Tricase',soloLocalita:true};
for(const status of [403,429,503,0,999]) test('fallback '+status,async()=>{
  const {service}=setup(status);
  const rows=await service.suggestions(input);
  assert.equal(rows.length,1);
  assert.equal(rows[0].description,'Tricase');
  assert.deepEqual(await service.details(rows[0].place_id),{lat:39.93,lng:18.35});
  assert.equal(await service.details('geoapify_'+'a'.repeat(36)),null);
});
test('Google OK',async()=>{
  const {service,calls}=setup(200);
  assert.equal((await service.suggestions(input))[0].place_id,'google');
  assert.equal(calls(),0);
});
test('indirizzi',async()=>{
  const {service}=setup(403);
  assert.equal((await service.suggestions({...input,soloLocalita:false})).length,2);
});
for(const args of [[403,-1],[403,1,false],[400,1]]) test('nessuna chiamata '+args,async()=>{
  const {service,calls}=setup(...args);
  await assert.rejects(service.suggestions(input));
  assert.equal(calls(),0);
});
