import {googleApiFetch} from './google-api-guard.service.js';

const fail=(code,status=400)=>Object.assign(new Error(code),{code,status});
const invalid=()=>{throw fail('MOBILE_GEO_INVALID_INPUT');};
const safeText=(v,min,max)=>typeof v==='string'&&v.trim().length>=min&&v.trim().length<=max&&!/[\x00-\x1f]/.test(v);
const point=(p)=>p&&Number.isFinite(p.lat)&&Number.isFinite(p.lng)&&Math.abs(p.lat)<=90&&Math.abs(p.lng)<=180&&!(p.lat===0&&p.lng===0);
const placeId=v=>typeof v==='string'&&/^[A-Za-z0-9._~-]{1,512}$/.test(v)&&!v.startsWith('turentu_')&&!v.startsWith('geoapify_');
const keys=(v,allowed)=>{if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!allowed.includes(k)))invalid();};
const coordinate=(x)=>({lat:x?.latitude,lng:x?.longitude});
const distance=(a,b)=>{
 const r=Math.PI/180,dLat=(b.lat-a.lat)*r,dLng=(b.lng-a.lng)*r;
 const h=Math.sin(dLat/2)**2+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dLng/2)**2;
 return 6371000*2*Math.asin(Math.sqrt(Math.max(0,Math.min(1,h))));
};
const STREET_TYPES=['street_address','route','premise','subpremise','intersection'];
const STRATEGIC_TYPES=['train_station','airport','hospital','university'];
const MASK_AUTOCOMPLETE='suggestions.placePrediction.placeId,suggestions.placePrediction.text';
const MASK_NEARBY='places.id,places.displayName,places.formattedAddress,places.location';
const MASK_DETAILS='location,formattedAddress';

export function validateMobileGeo(operation,input){
 switch(operation){
  case 'autocomplete':{
   keys(input,['text','country','addressesOnly','center']);
   if(!safeText(input.text,2,180)||input.country!==undefined&&(typeof input.country!=='string'||!/^[a-z]{2}$/i.test(input.country))||input.addressesOnly!==undefined&&typeof input.addressesOnly!=='boolean')invalid();
   if(input.center!==undefined){keys(input.center,['lat','lng']);if(!point(input.center))invalid();}
   return {text:input.text.trim(),country:(input.country??'it').toLowerCase(),addressesOnly:input.addressesOnly??false,center:input.center};
  }
  case 'suggestions':
   keys(input,['text']);if(!safeText(input.text,2,180))invalid();return {text:input.text.trim()};
  case 'suggestion-details':
   keys(input,['placeId']);if(typeof input.placeId!=='string'||! /^[A-Za-z0-9._~-]{1,512}$/.test(input.placeId))invalid();return {placeId:input.placeId};
  case 'details':
   keys(input,['placeId']);if(!placeId(input.placeId))invalid();return {placeId:input.placeId};
  case 'geocode':
   keys(input,['address']);if(!safeText(input.address,2,250))invalid();return {address:input.address.trim()};
  case 'nearby':
   keys(input,['center','kind']);keys(input.center,['lat','lng']);
   if(!point(input.center)||!['streets','strategic','strategic_local'].includes(input.kind))invalid();
   return {center:input.center,kind:input.kind};
  default:invalid();
 }
}
const circle=(p,radius)=>({circle:{center:{latitude:p.lat,longitude:p.lng},radius}});
const providerError=()=>fail('MOBILE_GEO_PROVIDER_UNAVAILABLE',503);

// No persistent cache. No arbitrary URL, key, field mask or radius supplied by callers.
// This service is NOT mounted until client authentication and router configuration are audited.
export function createMobileGeoService({getKey=()=>process.env.GOOGLE_MAPS_API_KEY,guardFetch=googleApiFetch,fetchImpl=globalThis.fetch,timeoutMs=6000}={}){
 async function request(source,path,{mask,body,params,signal}={}){
  const key=getKey();
  if(typeof key!=='string'||!key.trim())throw providerError();
  const timeout=AbortSignal.timeout(timeoutMs);
  const combined=signal?AbortSignal.any([signal,timeout]):timeout;
  combined.throwIfAborted();
  const geocode=path==='/maps/api/geocode/json';
  const url=new URL(path,geocode?'https://maps.googleapis.com':'https://places.googleapis.com');
  const headers={};
  if(geocode){for(const [k,v] of Object.entries(params??{}))url.searchParams.set(k,v);url.searchParams.set('key',key);}
  else{headers['X-Goog-Api-Key']=key;headers['X-Goog-FieldMask']=mask;}
  if(body)headers['Content-Type']='application/json';
  const response=await guardFetch(source,fetchImpl,url,{headers,method:body?'POST':'GET',...(body?{body:JSON.stringify(body)}:{}),signal:combined});
  if(!response.ok)throw providerError();
  try{return await response.json();}catch{throw providerError();}
 }
 async function execute(operation,raw,{signal}={}){
  const input=validateMobileGeo(operation,raw);
  switch(operation){
   case 'autocomplete':{
    const body={input:input.text,languageCode:'it',includedRegionCodes:[input.country],
      ...(input.addressesOnly?{includedPrimaryTypes:STREET_TYPES}:{}),
      ...(input.center?{locationRestriction:circle(input.center,1000)}:{})};
    const data=await request('mobile-geo-autocomplete','/v1/places:autocomplete',{mask:MASK_AUTOCOMPLETE,body,signal});
    const rows=data?.suggestions??[];
    if(!Array.isArray(rows))throw providerError();
    const seen=new Set(),out=[];
    for(const row of rows){
      const p=row?.placePrediction;
      if(placeId(p?.placeId)&&safeText(p.text?.text,1,1000)&&!seen.has(p.placeId)){
        seen.add(p.placeId);out.push({place_id:p.placeId,description:p.text.text});
      }
    }
    return out.slice(0,5);
   }
   case 'details':{
    const data=await request('mobile-geo-details','/v1/places/'+encodeURIComponent(input.placeId),{mask:MASK_DETAILS,signal});
    const p=coordinate(data?.location);
    return point(p)?{...p,formattedAddress:typeof data.formattedAddress==='string'?data.formattedAddress:''}:null;
   }
   case 'geocode':{
    const data=await request('mobile-geo-geocode','/maps/api/geocode/json',{params:{address:input.address,language:'it'},signal});
    if(data?.status==='ZERO_RESULTS')return null;
    if(data?.status!=='OK')throw providerError();
    const p=data.results?.[0]?.geometry?.location;
    return point(p)?{lat:p.lat,lng:p.lng}:null;
   }
   case 'nearby':{
    const strategic=input.kind!=='streets';
    const radius=input.kind==='strategic'?20000:1000;
    const body={languageCode:'it',regionCode:'IT',locationRestriction:circle(input.center,radius),
      rankPreference:'DISTANCE',maxResultCount:20,...(strategic?{includedTypes:STRATEGIC_TYPES}:{})};
    const data=await request('mobile-geo-nearby-'+input.kind,'/v1/places:searchNearby',{mask:MASK_NEARBY,body,signal});
    const rows=data?.places??[];
    if(!Array.isArray(rows))throw providerError();
    const seen=new Set(),out=[];
    for(const p of rows){
      const xy=coordinate(p?.location);
      if(!placeId(p?.id)||!point(xy)||!safeText(p.displayName?.text,1,1000)||seen.has(p.id))continue;
      const meters=distance(input.center,xy);
      if(meters>radius)continue;
      seen.add(p.id);
      const name=p.displayName.text,address=typeof p.formattedAddress==='string'?p.formattedAddress:'';
      out.push({place_id:p.id,description:address?name+', '+address:name,name,address,...xy,meters});
    }
    return out.sort((a,b)=>a.meters-b.meters).slice(0,strategic?12:20).map(({meters,...row})=>row);
   }
   default:throw fail('MOBILE_GEO_INVALID_OPERATION');
  }
 }
 return {execute};
}
