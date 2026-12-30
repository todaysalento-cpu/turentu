import {randomUUID} from 'node:crypto';
import {createGeoGateway,GeoProviderError} from './geo-gateway.service.js';
import {createGeoapifyProvider} from './geo-geoapify.provider.js';
import {createGeoBudget} from './geo-budget.service.js';
export function createSearchGeo({google,redisClient,ensureRedisReady,env=process.env,fetchImpl=globalThis.fetch,geoGuardFetch}) {
 const enabled=env.GEO_FALLBACK_ENABLED==='true' && !!env.GEOAPIFY_API_KEY?.trim();
 const provider=createGeoapifyProvider({apiKey:env.GEOAPIFY_API_KEY,fetchImpl,source:'geo-search-fallback',guardFetch:geoGuardFetch});
 const budget=createGeoBudget({redisClient,dailyLimit:Number(env.GEOAPIFY_DAILY_CREDIT_LIMIT??2500),rateLimit:Number(env.GEOAPIFY_REQUESTS_PER_SECOND??4)});
 const gateway=createGeoGateway({enabled,threshold:Number(env.GEO_CIRCUIT_BREAKER_FAILURE_THRESHOLD??3),cooldownMs:Number(env.GEO_CIRCUIT_BREAKER_COOLDOWN_MS??300000),google:{async autocomplete(input){try{return await google(input);}catch(e){if(enabled && (e.code==="GOOGLE_KEY_MISSING"||String(e.code??'').startsWith('GOOGLE_GUARD_')||[401,403,429].includes(e.http)||e.http>=500||['TimeoutError','TypeError'].includes(e.name)))throw new GeoProviderError('GOOGLE_SEARCH_UNAVAILABLE',{recoverable:true});throw e;}}},geoapify:provider,authorizeFallback:async(...args)=>{try{await ensureRedisReady();return await budget.authorizeFallback(...args);}catch{return false;}}});
 return {async suggestions(input){const result=await gateway.execute('autocomplete',input,{signal:input.signal});input.signal?.throwIfAborted();if(result.provider==='google')return result.data;
 const rows=[];for(const p of result.data){if(!Number.isFinite(p.lat)||!Number.isFinite(p.lon)||Math.abs(p.lat)>90||Math.abs(p.lon)>180||(!p.lat&&!p.lon))continue;
 if(input.soloLocalita&&!['city','town','village','municipality'].includes(p.resultType))continue;
 const description=input.soloLocalita?p.city||p.formatted:p.formatted;if(!description)continue;
 const place_id='geoapify_'+randomUUID();await redisClient.set('turentu:geo:search:'+place_id,JSON.stringify({lat:p.lat,lng:p.lon}),{EX:900});rows.push({place_id,description});}return rows;},
 async details(id){if(!enabled||!/^geoapify_[a-f0-9-]{36}$/.test(id))return null;await ensureRedisReady();const raw=await redisClient.get('turentu:geo:search:'+id);if(!raw)return null;const p=JSON.parse(raw);return Number.isFinite(p.lat)&&Number.isFinite(p.lng)&&Math.abs(p.lat)<=90&&Math.abs(p.lng)<=180&&(p.lat||p.lng)?p:null;}};
}
