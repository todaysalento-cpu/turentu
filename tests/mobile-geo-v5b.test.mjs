import test from 'node:test';
import assert from 'node:assert/strict';
import {createMobileGeoService,validateMobileGeo} from '../services/google-api/mobile-geo.service.js';
import {identifyGoogleApi} from '../services/google-api/google-api-guard.service.js';
const center={lat:40.35,lng:18.17};
const setup=(response)=>{
 const calls=[];
 const service=createMobileGeoService({getKey:()=> 'mock-only',fetchImpl:()=>{throw Error('network forbidden')},guardFetch:async(source,_transport,url,init)=>{
   calls.push({source,url,init,identified:identifyGoogleApi(url)});
   return {ok:true,json:async()=>response};
 }});
 return {service,calls};
};
test('validated operations cannot inject key, URL, masks, radius or unsupported IDs',()=>{
 for(const [op,arg] of [['autocomplete',{text:'Lecce',key:'x'}],['autocomplete',{text:'Lecce',country:123}],['details',{placeId:'../../'}],['details',{placeId:'turentu_1'}],['nearby',{center,kind:'strategic',radius:50000}],['nearby',{center:{lat:0,lng:0},kind:'streets'}],['geocode',{address:'\n\u0000x'}],['arbitrary',{}]]){
   assert.throws(()=>validateMobileGeo(op,arg),/INVALID_INPUT/);
 }
});
test('autocomplete uses one guarded Places New call and address/radius restrictions',async()=>{
 const x=setup({suggestions:[{placePrediction:{placeId:'abc',text:{text:'Via Roma'}}},{placePrediction:{placeId:'abc',text:{text:'Via Roma'}}}]});
 assert.deepEqual(await x.service.execute('autocomplete',{text:'Via Roma',center,addressesOnly:true}),[{place_id:'abc',description:'Via Roma'}]);
 const c=x.calls[0],body=JSON.parse(c.init.body);
 assert.equal(x.calls.length,1);assert.equal(c.identified.api,'places_autocomplete');assert.equal(body.locationRestriction.circle.radius,1000);assert.equal(body.includedPrimaryTypes.length,5);assert.equal(c.url.search,'');
 assert.equal(c.init.headers['X-Goog-FieldMask'],'suggestions.placePrediction.placeId,suggestions.placePrediction.text');
});
test('strategic replaces 4 autocomplete + up to 80 details with one nearby request, rejects remote points',async()=>{
 const x=setup({places:[{id:'one',displayName:{text:'Stazione'},formattedAddress:'Lecce',location:{latitude:40.36,longitude:18.17}},{id:'remote',displayName:{text:'Bari'},location:{latitude:41.1,longitude:16.87}}]});
 const result=await x.service.execute('nearby',{center,kind:'strategic'});
 assert.equal(x.calls.length,1);assert.equal(x.calls[0].identified.api,'places_nearby_search');assert.equal(JSON.parse(x.calls[0].init.body).locationRestriction.circle.radius,20000);
 assert.deepEqual(result,[{place_id:'one',description:'Stazione, Lecce',name:'Stazione',address:'Lecce',lat:40.36,lng:18.17}]);
});
test('details and geocode preserve coordinates and use the exact classified API',async()=>{
 const d=setup({location:{latitude:40.35,longitude:18.17},formattedAddress:'Lecce'});
 assert.deepEqual(await d.service.execute('details',{placeId:'abc'}),{...center,formattedAddress:'Lecce'});assert.equal(d.calls[0].identified.api,'places_details');
 const g=setup({status:'OK',results:[{geometry:{location:center}}]});
 assert.deepEqual(await g.service.execute('geocode',{address:'Lecce'}),center);assert.equal(g.calls[0].identified.api,'geocoding');
});
test('provider failures and aborted interactions do not retry or fall back outside guard',async()=>{
 let count=0;
 const service=createMobileGeoService({getKey:()=> 'mock',guardFetch:async()=>{count++;throw Error('GOOGLE_GUARD_LIMIT_DAILY_UNITS');}});
 await assert.rejects(service.execute('geocode',{address:'Lecce'}),/LIMIT_DAILY_UNITS/);
 const ctrl=new AbortController();ctrl.abort();
 await assert.rejects(service.execute('geocode',{address:'Lecce'},{signal:ctrl.signal}),{name:'AbortError'});
 assert.equal(count,1);
});

import {EventEmitter} from 'node:events';
import {createMobileGeoHandler,createMobileGeoRateLimiter} from '../services/google-api/mobile-geo-handler.js';
import {selectStrategicPoli} from '../services/search/search-poli-pubblici.service.js';
function reqres(operation,body){
 const req=Object.assign(new EventEmitter(),{params:{operation},body,is:()=>true});
 const res=Object.assign(new EventEmitter(),{writableEnded:false,statusCode:200,headers:{},set(k,v){this.headers[k]=v;return this;},status(n){this.statusCode=n;return this;},json(data){this.data=data;this.writableEnded=true;return this;}});
 return {req,res};
}
test('mobile route is disabled by default, validates before throttling and never hits provider when blocked',async()=>{
 let throttle=0,paid=0;
 const options={authorize:async()=>{throttle++;return false;},service:{execute:async()=>{paid++;}}};
 const off=createMobileGeoHandler({...options,enabled:()=>false});
 let x=reqres('geocode',{address:'Lecce'});await off(x.req,x.res);assert.equal(x.res.statusCode,503);
 const on=createMobileGeoHandler({...options,enabled:()=>true});
 x=reqres('bad',{address:'Lecce'});await on(x.req,x.res);assert.equal(x.res.statusCode,400);
 x=reqres('geocode',{address:'Lecce'});await on(x.req,x.res);assert.equal(x.res.statusCode,429);
 assert.equal(throttle,1);assert.equal(paid,0);
});
test('local catalog filters radius/categories and has priority without provider consumption',async()=>{
 const rows=[
 {id:'turentu_n1',kind:'stazione_ferroviaria',name:'Stazione Lecce',comune:'Lecce',lat:40.351,lng:18.17},
 {id:'turentu_n2',kind:'ospedale',name:'Ospedale',lat:40.45,lng:18.17},
 {id:'turentu_n3',kind:'aeroporto',name:'Aeroporto militare',lat:40.35,lng:18.17},
 {id:'turentu_n4',kind:'stadio',name:'Stadio',lat:40.35,lng:18.17}
 ];
 const local=selectStrategicPoli(rows,center,1000);
 assert.equal(local.length,1);assert.equal(local[0].place_id,'turentu_n1');assert.match(local[0].description,/OpenStreetMap/);
 let paid=0;
 const handler=createMobileGeoHandler({enabled:()=>true,authorize:async()=>true,nearbyCatalog:async(c,r)=>selectStrategicPoli(rows,c,r),
 catalogSuggestions:async()=>local,localDetails:async()=>center,service:{execute:async()=>{paid++;return [];}}});
 for(const [op,input] of [['nearby',{center,kind:'strategic_local'}],['suggestions',{text:'stazione'}],['suggestion-details',{placeId:'turentu_n1'}]]){
  const x=reqres(op,input);await handler(x.req,x.res);assert.equal(x.res.statusCode,200);assert.equal(x.res.headers['Cache-Control'],'no-store');
 }
 assert.equal(paid,0);
});
test('unavailable catalog falls through to one guarded call and quota errors do not leak URL or key',async()=>{
 let calls=0;
 const handler=createMobileGeoHandler({enabled:()=>true,authorize:async()=>true,nearbyCatalog:async()=>{throw Error('catalog missing');},
 service:{execute:async()=>{calls++;throw Object.assign(Error('secret'),{code:'GOOGLE_GUARD_LIMIT_DAILY_UNITS'});}}});
 const x=reqres('nearby',{center,kind:'strategic'});
 await handler(x.req,x.res);assert.equal(calls,1);assert.equal(x.res.statusCode,429);assert.deepEqual(x.res.data,{error:'MOBILE_GEO_QUOTA'});
});
test('global endpoint throttle is Redis-backed and fails closed on connection failure',async()=>{
 let n=0;
 const limit=createMobileGeoRateLimiter(async()=>({isReady:true,eval:async(script,{keys,arguments:args})=>{
  assert.match(script,/PEXPIRE/);assert.equal(keys.length,1);return ++n<=Number(args[0])?1:0;
 }}));
 for(let i=0;i<60;i++)assert.equal(await limit(),true);
 assert.equal(await limit(),false);
 await assert.rejects(createMobileGeoRateLimiter(async()=>null)(),/RATE_UNAVAILABLE/);
});
test('aborted connection while waiting for catalog does not initiate a Google request',async()=>{
 let paid=0,release;
 const handler=createMobileGeoHandler({enabled:()=>true,authorize:async()=>true,nearbyCatalog:()=>new Promise(r=>{release=r;}),service:{execute:async()=>{paid++;}}});
 const x=reqres('nearby',{center,kind:'strategic'});
 const pending=handler(x.req,x.res);
 await Promise.resolve();await Promise.resolve();
 x.req.emit('aborted');release([]);
 await pending;assert.equal(paid,0);assert.equal(x.res.writableEnded,false);
});

import {blankPolicy,normalizePolicy,providerConfig} from '../services/google-api/api-guard-policy.js';
test('Admin mobile group disables Google and Geoapify calls using the aggregate caller',()=>{
 const p=blankPolicy();
 p.google.enabled=true;p.google.dailyMicroEur=10000;p.google.monthlyMicroEur=20000;p.google.apiEnabled.places_autocomplete=true;p.google.rates.places_autocomplete=100;
 p.geoapify.enabled=true;p.geoapify.dailyCredits=10;p.geoapify.monthlyCredits=20;p.geoapify.apiEnabled.autocomplete=true;
 p.google.blockedGroups.push('mobile');p.geoapify.blockedGroups.push('mobile');
 const snapshot={policy:normalizePolicy(p),revision:'1'};
 assert.equal(providerConfig(snapshot,'google','places_autocomplete','route-search','mobile-geo').reason,'MODULE_DISABLED');
 assert.equal(providerConfig(snapshot,'geoapify','autocomplete','geo-search-fallback','mobile-geo').reason,'MODULE_DISABLED');
});
