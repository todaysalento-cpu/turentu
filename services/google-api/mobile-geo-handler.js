import {withGoogleApiContext} from './google-api-guard.service.js';
import {createMobileGeoService,validateMobileGeo} from './mobile-geo.service.js';
const RATE_KEY='turentu:mobile-geo:v5b:rate';
export const MOBILE_GEO_REQUESTS_PER_MINUTE=60;
const RATE_SCRIPT=`
local n=redis.call('INCR',KEYS[1])
if n==1 then redis.call('PEXPIRE',KEYS[1],60000) end
return n<=tonumber(ARGV[1]) and 1 or 0
`;
// The existing search routes are public. Use a shared Redis throttle instead
// of trusting spoofable forwarded IP headers on an unverified proxy setup.
export function createMobileGeoRateLimiter(getRedis,{key=RATE_KEY}={}){
 return async()=>{
  const redis=await getRedis();
  if(!redis?.isReady)throw Error('MOBILE_GEO_RATE_UNAVAILABLE');
  return Number(await redis.eval(RATE_SCRIPT,{keys:[key],arguments:[String(MOBILE_GEO_REQUESTS_PER_MINUTE)]}))===1;
 };
}
export function createMobileGeoHandler({enabled=()=>process.env.MOBILE_GEO_V5B_ENABLED==='true',
 service=createMobileGeoService(),authorize,nearbyCatalog=async()=>[],catalogSuggestions=async()=>[],externalSuggestions,localDetails}={}){
 return async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(!enabled())return res.status(503).json({error:'MOBILE_GEO_DISABLED'});
  if(!req.is('application/json'))return res.status(415).json({error:'MOBILE_GEO_INVALID_INPUT'});
  let input;
  try { input=validateMobileGeo(req.params.operation,req.body); }
  catch{return res.status(400).json({error:'MOBILE_GEO_INVALID_INPUT'});}
  const controller=new AbortController();
  const close=()=>{if(!res.writableEnded)controller.abort();};
  req.once('aborted',close);res.once('close',close);
  try {
   if(typeof authorize!=='function')throw Error('MOBILE_GEO_RATE_UNAVAILABLE');
   const allowed=await authorize();
   controller.signal.throwIfAborted();
   if(!allowed)return res.status(429).json({error:'MOBILE_GEO_RATE_LIMIT'});
   const operation=req.params.operation;
   const data=await withGoogleApiContext('mobile-geo',async()=>{
    if(operation==='suggestions'){
     const local=await catalogSuggestions(input.text).catch(()=>[]);
     controller.signal.throwIfAborted();
     if(Array.isArray(local)&&local.length)return local;
     if(typeof externalSuggestions!=='function')throw Error('MOBILE_GEO_UNAVAILABLE');
     return externalSuggestions(input.text,controller.signal);
    }
    if(operation==='suggestion-details'){
     if(input.placeId.startsWith('istat_'))return null;
     if(/^(turentu_|geoapify_)/.test(input.placeId)){
      if(typeof localDetails!=='function')throw Error('MOBILE_GEO_UNAVAILABLE');
      return localDetails(input.placeId);
     }
     return service.execute('details',input,{signal:controller.signal});
    }
    if(operation==='nearby'&&input.kind!=='streets'){
     const local=await nearbyCatalog(input.center,input.kind==='strategic'?20000:1000).catch(()=>[]);
     controller.signal.throwIfAborted();
     if(Array.isArray(local)&&local.length)return local;
    }
    return service.execute(operation,req.body,{signal:controller.signal});
   });
   if(!controller.signal.aborted&&!res.writableEnded)return res.json(data);
  }catch(e){
   if(controller.signal.aborted||res.writableEnded)return;
   const limited=typeof e?.code==='string'&&e.code.startsWith('GOOGLE_GUARD_LIMIT_');
   return res.status(limited?429:503).json({error:limited?'MOBILE_GEO_QUOTA':'MOBILE_GEO_UNAVAILABLE'});
  }finally{
   req.removeListener('aborted',close);res.removeListener('close',close);
  }
 };
}
