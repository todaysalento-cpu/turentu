// Configuration contains only limits, statuses and rates, never credentials.
export const GOOGLE_APIS=Object.freeze(['distance_matrix','directions','geocoding','places_autocomplete','places_details','places_text_search','places_nearby_search']);
// Hard ceilings: support recommendation for distance/directions/details,
// and observed 100/day for search/autocomplete. Geocoding 100 is a chosen
// operational ceiling, not a quoted Google free-tier entitlement.
export const GOOGLE_DAILY_UNIT_CEILINGS=Object.freeze({
  distance_matrix:322,directions:322,geocoding:100,places_autocomplete:100,
  places_details:161,places_text_search:100,places_nearby_search:100
});
export const GEO_APIS=Object.freeze(['autocomplete','geocode','reverse','route']);
export const MODULE_GROUPS=Object.freeze(['ncc','pixel','backfill','diagnostics','mobile']);
const MAX=1e12;
export const policyError=(code,status=400)=>Object.assign(new Error(code),{code,status});
const fail=()=>{throw policyError('API_GUARD_POLICY_INVALID');};
const isObj=o=>o&&typeof o==='object'&&!Array.isArray(o)&&[Object.prototype,null].includes(Object.getPrototypeOf(o));
const checkKeys=(o,keys)=>{if(!isObj(o)||Object.keys(o).length!==keys.length||keys.some(k=>!Object.hasOwn(o,k)))fail();};
const count=(n,max=MAX)=>{if(!Number.isSafeInteger(n)||n<0||n>max)fail();return n;};
const bool=b=>{if(typeof b!=='boolean')fail();return b;};
const tag=s=>typeof s==='string'&&/^[a-zA-Z0-9_.-]{1,80}$/.test(s)&&!['__proto__','constructor','prototype'].includes(s);
const mapExact=(o,keys,fn)=>{checkKeys(o,keys);return Object.fromEntries(keys.map(k=>[k,fn(o[k])]));};
function capMap(o,keys){
  if(!isObj(o)||Object.keys(o).length>100)fail();
  return Object.fromEntries(Object.entries(o).map(([k,v])=>{
    if(!tag(k)||(keys&&!keys.includes(k)))fail();
    return [k,count(v)];
  }));
}
function groupList(v){
  if(!Array.isArray(v)||v.length>MODULE_GROUPS.length||v.some(x=>!MODULE_GROUPS.includes(x))||new Set(v).size!==v.length)fail();
  return [...v].sort();
}
function common(s,keys){
  const warningPercent=count(s.warningPercent,100);if(warningPercent<1)fail();
  return {enabled:bool(s.enabled),warningPercent,apiEnabled:mapExact(s.apiEnabled,keys,bool),
    apiCaps:capMap(s.apiCaps,keys),callerCaps:capMap(s.callerCaps),blockedGroups:groupList(s.blockedGroups)};
}
export function normalizePolicy(p){
  checkKeys(p,['google','geoapify']);
  const g=p.google,a=p.geoapify;
  const googleKeys=['enabled','warningPercent','dailyMicroEur','monthlyMicroEur','rates','apiEnabled','apiCaps','callerCaps','blockedGroups'];
  checkKeys(g,Object.hasOwn(g??{},'dailyUnitCaps')?[...googleKeys,'dailyUnitCaps']:googleKeys);
  checkKeys(a,['enabled','warningPercent','dailyCredits','monthlyCredits','monthlyPlanMicroEur','apiEnabled','apiCaps','callerCaps','blockedGroups']);
  const google={...common(g,GOOGLE_APIS),dailyMicroEur:count(g.dailyMicroEur),monthlyMicroEur:count(g.monthlyMicroEur),rates:mapExact(g.rates,GOOGLE_APIS,n=>count(n,100_000_000))};
  google.dailyUnitCaps=Object.hasOwn(g,'dailyUnitCaps')?mapExact(g.dailyUnitCaps,GOOGLE_APIS,n=>count(n)): {...GOOGLE_DAILY_UNIT_CEILINGS};
  if(GOOGLE_APIS.some(k=>google.dailyUnitCaps[k]>GOOGLE_DAILY_UNIT_CEILINGS[k]))fail();
  const geoapify={...common(a,GEO_APIS),dailyCredits:count(a.dailyCredits),monthlyCredits:count(a.monthlyCredits),monthlyPlanMicroEur:a.monthlyPlanMicroEur===null?null:count(a.monthlyPlanMicroEur)};
  for(const [x,day,month] of [[google,google.dailyMicroEur,google.monthlyMicroEur],[geoapify,geoapify.dailyCredits,geoapify.monthlyCredits]]){
    if(x.enabled&&(!(day>0&&month>0&&day<=month)||!Object.values(x.apiEnabled).some(Boolean)))fail();
    if(Object.values(x.apiCaps).some(n=>n>month)||Object.values(x.callerCaps).some(n=>n>month))fail();
  }
  if(google.enabled&&GOOGLE_APIS.some(k=>google.apiEnabled[k]&&google.rates[k]===0))fail();
  return {google,geoapify};
}
export function blankPolicy(){
  const blank=keys=>({enabled:false,warningPercent:80,apiEnabled:Object.fromEntries(keys.map(k=>[k,false])),apiCaps:{},callerCaps:{},blockedGroups:MODULE_GROUPS.filter(g=>g!=='mobile')});
  return {google:{...blank(GOOGLE_APIS),dailyMicroEur:0,monthlyMicroEur:0,dailyUnitCaps:{...GOOGLE_DAILY_UNIT_CEILINGS},rates:Object.fromEntries(GOOGLE_APIS.map(k=>[k,0]))},
    geoapify:{...blank(GEO_APIS),dailyCredits:0,monthlyCredits:0,monthlyPlanMicroEur:null}};
}
export function moduleGroup(source,caller){
  const tags=[source,caller];
  if(tags.some(t=>t.startsWith('mobile-geo')))return 'mobile';
  if(tags.some(t=>t.startsWith('backfill-')))return 'backfill';
  if(tags.some(t=>t.startsWith('diagnostic-')))return 'diagnostics';
  if(tags.some(t=>t.startsWith('ncc-')))return 'ncc';
  if(tags.some(t=>t.startsWith('pixel-')))return 'pixel';
  return null;
}
export function providerConfig(snapshot,provider,api,source,caller){
  const p=snapshot.policy[provider];
  const geo=provider==='geoapify';
  const groups=[moduleGroup(source,source),moduleGroup(caller,caller)];
  const reason=!p.enabled?'DISABLED':!p.apiEnabled[api]?'API_DISABLED':groups.some(group=>group&&p.blockedGroups.includes(group))?'MODULE_DISABLED':'';
  return {reason,day:geo?p.dailyCredits:p.dailyMicroEur,month:geo?p.monthlyCredits:p.monthlyMicroEur,
    rates:geo?null:p.rates,dailyUnitCaps:geo?null:p.dailyUnitCaps,apiCaps:p.apiCaps,callerCaps:p.callerCaps,revision:snapshot.revision};
}

// Administrative guardrail independent from editable operational budgets.
// These are technical ceilings, not contractual plan allowances.
export function policyCeilings(env=process.env){
  const read=(key,fallback)=>{
    const value=env[key]===undefined?fallback:Number(env[key]);
    if(!Number.isSafeInteger(value)||value<1||value>1e12)throw policyError('API_GUARD_CEILING_INVALID',503);
    return value;
  };
  return {googleDailyMicroEur:read('API_GUARD_GOOGLE_MAX_DAILY_MICRO_EUR',10_000_000),
    googleMonthlyMicroEur:read('API_GUARD_GOOGLE_MAX_MONTHLY_MICRO_EUR',100_000_000),
    geoDailyCredits:read('GEOAPIFY_DAILY_CREDIT_LIMIT',2500),
    geoMonthlyCredits:read('API_GUARD_GEO_MAX_MONTHLY_CREDITS',75000)};
}
export function enforceCeilings(policy,env=process.env){
  const cap=policyCeilings(env);
  if(policy.google.enabled&&(policy.google.dailyMicroEur>cap.googleDailyMicroEur||policy.google.monthlyMicroEur>cap.googleMonthlyMicroEur)||
    policy.geoapify.enabled&&(policy.geoapify.dailyCredits>cap.geoDailyCredits||policy.geoapify.monthlyCredits>cap.geoMonthlyCredits))
    throw policyError('API_GUARD_HARD_CEILING');
  return policy;
}
