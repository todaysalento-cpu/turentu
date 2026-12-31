import { providerConfig,normalizePolicy,enforceCeilings,GOOGLE_DAILY_UNIT_CEILINGS } from './api-guard-policy.js';
import { adminConfigEnabled,getLivePolicy } from './api-guard-config-store.js';
import { enforceLiveScriptPermission } from './paid-script-policy.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const context = new AsyncLocalStorage();
const pixelCycle = new AsyncLocalStorage();
const POLICY_DENIALS = new Set(['DISABLED','API_DISABLED','MODULE_DISABLED']);

async function runPixelCycle(run) {
  const scope={byGuard:new Map(),closed:false};
  return pixelCycle.run(scope,async()=>{
    try {return await run();}
    finally {
      scope.closed=true;
      for(const entries of scope.byGuard.values()) {
        for(const entry of entries.values()) {
          if(entry.count===0) continue;
          try {await entry.flush(entry.count);}
          catch {console.warn('[API_GUARD] PIXEL_SUPPRESSED_COUNTER_NOT_RECORDED');}
        }
      }
    }
  });
}
const PREFIX = 'turentu:google-api-guard:v1:{ledger}';
const TTL = 400 * 86400;
const MICRO = 1_000_000;
const APIS = Object.freeze(['distance_matrix','directions','geocoding',
  'places_autocomplete','places_details','places_text_search','places_nearby_search']);
const clock = zone => new Intl.DateTimeFormat('en-CA', {timeZone:zone, year:'numeric', month:'2-digit', day:'2-digit'});
const err = code => Object.assign(new Error(code), {code, status:503});
const positive = (v, max=Number.MAX_SAFE_INTEGER) => {
  const n=Number(v);
  if (!Number.isSafeInteger(n) || n<=0 || n>max) throw err('GOOGLE_GUARD_CONFIG_INVALID');
  return n;
};
const tag = s => {
  if(typeof s!=='string'|| !/^[a-zA-Z0-9_.-]{1,80}$/.test(s)) throw err('GOOGLE_GUARD_SOURCE_INVALID');
  return s;
};

export function withGoogleApiContext(caller, run) {
  caller=tag(caller);
  return context.run(caller,()=>{
    if(caller==='pixel-worker' && !pixelCycle.getStore()) return runPixelCycle(run);
    return run();
  });
}
export function identifyGoogleApi(input) {
  let u;
  try { u=new URL(input); } catch { throw err('GOOGLE_GUARD_URL_INVALID'); }
  if(u.protocol!=='https:'||u.port||u.username||u.password) throw err('GOOGLE_GUARD_URL_INVALID');
  let api, units=1;
  if(u.hostname==='maps.googleapis.com') {
    const path=u.pathname;
    if(path==='/maps/api/distancematrix/json') {
      api='distance_matrix';
      const count = key => {
        const value=u.searchParams.get(key);
        if(!value || value.split('|').some(x=>!x.trim())) throw err('GOOGLE_GUARD_MATRIX_INVALID');
        return value.split('|').length;
      };
      units=count('origins')*count('destinations');
    } else if(path==='/maps/api/directions/json') api='directions';
    else if(path==='/maps/api/geocode/json') api='geocoding';
  } else if(u.hostname==='places.googleapis.com') {
    if(u.pathname==='/v1/places:autocomplete') api='places_autocomplete';
    else if(u.pathname==='/v1/places:searchText') api='places_text_search';
    else if(u.pathname==='/v1/places:searchNearby') api='places_nearby_search';
    else if(/^\/v1\/places\/[^/]+$/.test(u.pathname)) api='places_details';
  }
  if(!api) throw err('GOOGLE_GUARD_API_UNCLASSIFIED');
  return {api,units:positive(units,100000)};
}

// Reference scenario from the customer-provided November 2026 billing support email.
const HISTORICAL = Object.freeze([
  ['distance_matrix',10000,51369,185.77],
  ['directions',10000,26926,76.01],
  ['places_text_search',5000,6616,46.44],
  ['places_nearby_search',5000,6012,29.08]
]);
export function historicalGoogleScenario(month,observedDays,days) {
  const hasProjection=Number.isInteger(observedDays)&&observedDays>0&&Number.isInteger(days)&&days>=observedDays;
  const rows=HISTORICAL.map(([api,free,novemberUnits,novemberCostEur])=>{
    const rate=novemberCostEur/(novemberUnits-free);
    const units=Math.max(0,Number(month['api:'+api+':reserved_units']??0)||0);
    const predicted=hasProjection?Math.ceil(units*days/observedDays):null;
    return {api,free,novemberUnits,novemberCostEur,referenceEurPer1000:Math.round(rate*100000)/100,
      units,predicted,estimatedEur:Math.max(0,units-free)*rate,
      projectionEur:predicted===null?null:Math.max(0,predicted-free)*rate};
  });
  const rounded=x=>Math.round(x*100)/100;
  return {method:'illustrative_historical_november_2026_four_skus_no_prior_usage_no_tax',
    estimatedEur:rounded(rows.reduce((a,r)=>a+r.estimatedEur,0)),
    projectionEur:hasProjection?rounded(rows.reduce((a,r)=>a+r.projectionEur,0)):null,
    rows:rows.map(r=>({...r,estimatedEur:rounded(r.estimatedEur),projectionEur:r.projectionEur===null?null:rounded(r.projectionEur)}))};
}
function config(env) {
  if(env.GOOGLE_API_GUARD_MODE!=='enforce') throw err('GOOGLE_GUARD_DISABLED');
  let rates, callerCaps;
  try {
    rates=JSON.parse(env.GOOGLE_API_GUARD_RATES_MICRO_EUR || '{}');
    callerCaps=JSON.parse(env.GOOGLE_API_GUARD_CALLER_MONTHLY_MICRO_EUR || '{}');
  } catch {throw err('GOOGLE_GUARD_CONFIG_INVALID');}
  if(!rates || typeof rates!=='object' || Array.isArray(rates) ||
      !callerCaps || typeof callerCaps!=='object' || Array.isArray(callerCaps)) throw err('GOOGLE_GUARD_CONFIG_INVALID');
  for(const a of APIS) positive(rates[a],MICRO*100);
  for(const [k,v] of Object.entries(callerCaps)){tag(k);positive(v,1e12);}
  return {rates, callerCaps, day:positive(env.GOOGLE_API_GUARD_DAILY_MICRO_EUR,1e12),
    month:positive(env.GOOGLE_API_GUARD_MONTHLY_MICRO_EUR,1e12)};
}

export function identifyGeoapifyApi(input) {
  let u;
  try { u=new URL(input); } catch { throw err('GEOAPIFY_GUARD_URL_INVALID'); }
  if(u.protocol!=='https:'||u.port||u.username||u.password||u.hostname!=='api.geoapify.com')
    throw err('GEOAPIFY_GUARD_URL_INVALID');
  const api=({'/v1/geocode/autocomplete':'autocomplete','/v1/geocode/search':'geocode',
    '/v1/geocode/reverse':'reverse','/v1/routing':'route'})[u.pathname];
  if(!api) throw err('GEOAPIFY_GUARD_API_UNCLASSIFIED');
  if(api==='route' && (u.searchParams.get('mode')!=='drive'||u.searchParams.get('waypoints')?.split('|').length!==2))
    throw err('GEOAPIFY_GUARD_ROUTE_UNSUPPORTED');
  return {api,units:api==='route'?10:1};
}
function geoConfig(env) {
  if(env.GEOAPIFY_API_GUARD_MODE!=='enforce') throw err('GEOAPIFY_GUARD_DISABLED');
  let callerCaps;
  try {callerCaps=JSON.parse(env.GEOAPIFY_API_GUARD_CALLER_MONTHLY_CREDITS||'{}');}
  catch {throw err('GEOAPIFY_GUARD_CONFIG_INVALID');}
  if(!callerCaps||typeof callerCaps!=='object'||Array.isArray(callerCaps)) throw err('GEOAPIFY_GUARD_CONFIG_INVALID');
  for(const [k,v] of Object.entries(callerCaps)){tag(k);positive(v,1e12);}
  return {callerCaps,day:positive(env.GEOAPIFY_DAILY_CREDIT_LIMIT??2500,1e12),
    month:positive(env.GEOAPIFY_API_GUARD_MONTHLY_CREDITS,1e12)};
}

const RESERVE = `
local cost=tonumber(ARGV[1])
local units=tonumber(ARGV[2])
local daily=tonumber(ARGV[3])
local monthly=tonumber(ARGV[4])
local cap=tonumber(ARGV[5])
local api=ARGV[6]
local source=ARGV[7]
local caller=ARGV[8]
local ttl=tonumber(ARGV[9])
local metric=ARGV[10]
local observedDay=ARGV[11]
local forced=ARGV[12] or ''
local apiCap=tonumber(ARGV[13] or '0')
local unitCap=tonumber(ARGV[14] or '-1')
local blockedCount=tonumber(ARGV[15] or '1')
if ARGV[15] and (cost~=0 or blockedCount<1 or blockedCount~=math.floor(blockedCount)
  or (forced~='DISABLED' and forced~='API_DISABLED' and forced~='MODULE_DISABLED')) then
  return redis.error_reply('INVALID_SUPPRESSED_BATCH')
end
local apiDayUnits=tonumber(redis.call('HGET',KEYS[1],'api:'..api..':reserved_units') or '0')
local totalDay=tonumber(redis.call('HGET',KEYS[1],metric) or '0')
local totalMonth=tonumber(redis.call('HGET',KEYS[2],metric) or '0')
local callerMonth=tonumber(redis.call('HGET',KEYS[2],'caller:'..caller..':'..metric) or '0')
local apiMonth=tonumber(redis.call('HGET',KEYS[2],'api:'..api..':'..metric) or '0')
local reason='OK'
if forced~='' then reason=forced
elseif unitCap>=0 and apiDayUnits+units>unitCap then reason='DAILY_UNITS'
elseif totalDay+cost>daily then reason='DAILY'
elseif totalMonth+cost>monthly then reason='MONTHLY'
elseif cap>0 and callerMonth+cost>cap then reason='CALLER'
elseif apiCap>0 and apiMonth+cost>apiCap then reason='API' end
redis.call('HSETNX',KEYS[2],'first_observed_day',observedDay)
for _,key in ipairs(KEYS) do
  if reason~='OK' then
    for _,p in ipairs({'','api:'..api..':','source:'..source..':','caller:'..caller..':'}) do
      redis.call('HINCRBY',key,p..'blocked',blockedCount)
      if ARGV[15] then redis.call('HINCRBY',key,p..'suppressed',blockedCount) end
    end
  else
    for _,p in ipairs({'','api:'..api..':','source:'..source..':','caller:'..caller..':'}) do
      redis.call('HINCRBY',key,p..'authorized_requests',1)
      redis.call('HINCRBY',key,p..'reserved_units',units)
      redis.call('HINCRBY',key,p..metric,cost)
    end
  end
  redis.call('EXPIRE',key,ttl)
end
return reason
`;

const OUTCOME = `
for _,key in ipairs(KEYS) do
  for _,p in ipairs({'','api:'..ARGV[1]..':','source:'..ARGV[2]..':','caller:'..ARGV[3]..':'}) do
    redis.call('HINCRBY',key,p..ARGV[4],1)
  end
  redis.call('EXPIRE',key,tonumber(ARGV[5]))
end
return 1
`;

function period(now, zone) {
  const parts=Object.fromEntries(clock(zone).formatToParts(now).map(x=>[x.type,x.value]));
  const month=parts.year+'-'+parts.month;
  return {month,day:month+'-'+parts.day,daysElapsed:Number(parts.day),
    days: new Date(Date.UTC(Number(parts.year),Number(parts.month),0)).getUTCDate()};
}
const keysFor = (p,prefix) => [prefix+':day:'+p.day,prefix+':month:'+p.month];

async function liveRedis() {
  const {redisClient,ensureRedisReady}=await import('../../redis.js');
  await ensureRedisReady();
  return redisClient;
}

function createLedgerGuard({env=process.env,getRedis=liveRedis,now=()=>new Date(),provider='google',namespace,getPolicy,isPolicyEnabled}={}) {
  const geo=provider==='geoapify';
  const zone=geo?'UTC':'America/Los_Angeles';
  const prefix=namespace??(geo?'turentu:geoapify-api-guard:v2:{ledger}':PREFIX);
  const metric=geo?'reserved_credits':'reserved_micro_eur';
  const code=p=>(geo?'GEOAPIFY':'GOOGLE')+'_GUARD_'+p;
  const getPeriod=()=>period(now(),zone);
  async function redis(){
    try {
      const c=await getRedis();
      if(!c?.isReady) throw new Error();
      return c;
    } catch {throw err(code('REDIS_UNAVAILABLE'));}
  }

  async function snapshot(){
    if(!getPolicy||(isPolicyEnabled&&!isPolicyEnabled()))return null;
    try{const p=await getPolicy();if(!p||typeof p.revision!=='string'||!/^\d{1,15}$/.test(p.revision))throw new Error();return {...p,policy:enforceCeilings(normalizePolicy(p.policy),env)};}catch{throw err(code('POLICY_UNAVAILABLE'));}
  }
  const scopeId=Symbol(provider);
  async function request(source,fetchImpl,input,init={}) {
    source=tag(source);
    const caller=context.getStore() ?? source;
    const {api,units}=geo?identifyGeoapifyApi(input):identifyGoogleApi(input);
    if(typeof fetchImpl!=='function') throw err(code('TRANSPORT_INVALID'));
    if(init.signal?.aborted) throw err(code('ABORTED'));
    const scope=caller==='pixel-worker'?pixelCycle.getStore():null;
    let entries;
    let denialKey;
    // Memoize only explicit negative authorization for this tick, never data
    // or permission to send. Separate source/API/provider and billing day.
    if(scope&&!scope.closed) {
      if(!scope.byGuard.has(scopeId)) scope.byGuard.set(scopeId,new Map());
      entries=scope.byGuard.get(scopeId);
      denialKey=JSON.stringify([getPeriod().day,api,source]);
      const prior=entries.get(denialKey);
      if(prior) {
        prior.count++;
        throw err(code('LIMIT_')+prior.reason);
      }
    }
    const policy=await snapshot();
    const cfg=policy?providerConfig(policy,provider,api,source,caller):(geo?geoConfig(env):config(env));
    const cost=cfg.reason?0:geo?units:positive(units*Number(cfg.rates[api]),1e12);
    const p=getPeriod();
    const keys=keysFor(p,prefix);
    const c=await redis();
    const args=[cost,units,cfg.day,cfg.month,
        Object.hasOwn(cfg.callerCaps,caller)?cfg.callerCaps[caller]:0,api,source,caller,TTL,metric,p.daysElapsed,cfg.reason??'',cfg.apiCaps?.[api]??0,geo?-1:(cfg.dailyUnitCaps??GOOGLE_DAILY_UNIT_CEILINGS)[api]].map(String);
    let result;
    try {result=await c.eval(RESERVE,{keys,arguments:args});}
    catch {throw err(code('RESERVATION_FAILED'));}
    if(result!=='OK') {
      if(entries&&!scope.closed&&policy&&POLICY_DENIALS.has(result)&&cfg.reason===result) {
        denialKey=JSON.stringify([p.day,api,source]);
        if(!entries.has(denialKey)) entries.set(denialKey,{reason:result,count:0,
          flush:async count=>{
            // The same forced denial can only increment blocked/suppressed.
            // Reuse the original period even if the tick crosses midnight.
            const client=await redis();
            await client.eval(RESERVE,{keys,arguments:[...args,String(count)]});
          }});
      }
      throw err(code('LIMIT_')+(['DAILY','DAILY_UNITS','MONTHLY','CALLER','API','DISABLED','API_DISABLED','MODULE_DISABLED'].includes(result)?result:'UNKNOWN'));
    }
    // Never refund a reservation: the provider may have processed a timed-out request.
    const record = async outcome => {
      try {await c.eval(OUTCOME,{keys,arguments:[api,source,caller,outcome,String(TTL)]});}
      catch {console.warn('[GOOGLE_GUARD] OUTCOME_NOT_RECORDED');}
    };
    if(init.signal?.aborted){await record('aborted_before_send');throw err(code('ABORTED'));}
    if(policy) {
      let latest;
      try{latest=await snapshot();}catch(e){await record('policy_abort');throw e;}
      if(!latest||latest.revision!==policy.revision){await record('policy_abort');throw err(code('POLICY_CHANGED'));}
    }
    if(init.signal?.aborted){await record('aborted_before_send');throw err(code('ABORTED'));}
    let response;
    try {response=await fetchImpl(input,{...init,redirect:'error'});}
    catch{await record('transport_error');throw err(code('TRANSPORT_ERROR'));}
    await record(response.ok?'http_ok':'http_error');
    return response;
  }

  async function report() {
    const p=getPeriod();
    const policy=await snapshot();
    const cfg=policy?.policy[provider];
    const c=await redis();
    const [day,month]=await Promise.all(keysFor(p,prefix).map(k=>c.hGetAll(k)));
    const convert=o=>Object.fromEntries(Object.entries(o).map(([k,v])=>[k,Number(v)]));
    const d=convert(day), m=convert(month);
    const first=m.first_observed_day;
    const observedDays=Number.isInteger(first)&&first>=1&&first<=p.daysElapsed?p.daysElapsed-first+1:null;
    if(geo){
      const credits=m.reserved_credits??0;
      const plan=env.GEOAPIFY_API_GUARD_MONTHLY_PLAN_MICRO_EUR;
      const fixed=plan!==undefined&&/^\d+$/.test(plan)&&Number.isSafeInteger(Number(plan))?Number(plan)/MICRO:null;
      return {period:p,observedDays,method:'conservative_credits_reserved_no_settlement',day:d,month:m,
        reservedCredits:credits,projectionCredits:observedDays===null?null:Math.ceil(credits*p.days/observedDays),
        budgetDailyCredits:cfg?cfg.dailyCredits:Number(env.GEOAPIFY_DAILY_CREDIT_LIMIT??2500),
        budgetMonthlyCredits:cfg?cfg.monthlyCredits:Number(env.GEOAPIFY_API_GUARD_MONTHLY_CREDITS||0),
        monthlyPlanEur:cfg?(cfg.monthlyPlanMicroEur===null?null:cfg.monthlyPlanMicroEur/MICRO):fixed,mode:cfg?(cfg.enabled?'enforce':'disabled'):(env.GEOAPIFY_API_GUARD_MODE??'disabled'),revision:policy?.revision??null};
    }
    const spent=(m.reserved_micro_eur??0)/MICRO;
    return {period:p, observedDays, currency:'EUR', method:'gross_conservative_reservation_no_free_allowance',
      day:d,month:m,reservedEur:spent,dailyUnitCaps:cfg?.dailyUnitCaps??{...GOOGLE_DAILY_UNIT_CEILINGS},
      historicalScenario:historicalGoogleScenario(m,observedDays,p.days),
      projectionEur:observedDays===null?null:Math.round(spent*p.days/observedDays*100)/100,
      budgetDailyEur:(cfg?cfg.dailyMicroEur:Number(env.GOOGLE_API_GUARD_DAILY_MICRO_EUR||0))/MICRO,
      budgetMonthlyEur:(cfg?cfg.monthlyMicroEur:Number(env.GOOGLE_API_GUARD_MONTHLY_MICRO_EUR||0))/MICRO,
      mode:cfg?(cfg.enabled?'enforce':'disabled'):(env.GOOGLE_API_GUARD_MODE??'disabled'),revision:policy?.revision??null};
  }
  async function history(days=30){
    if(!Number.isSafeInteger(days)||days<1||days>90)throw err(code('HISTORY_INVALID'));
    const p=getPeriod();const c=await redis();
    const first=new Date(p.day+'T00:00:00Z');
    const dates=Array.from({length:days},(_,i)=>new Date(first.getTime()-i*86400000).toISOString().slice(0,10));
    const data=await Promise.all(dates.map(date=>c.hGetAll(prefix+':day:'+date)));
    return dates.map((date,i)=>{const h=data[i];return {date,provider,observed:Object.keys(h).length>0,
      authorizedRequests:Number(h.authorized_requests??0),reservedUnits:Number(h.reserved_units??0),
      reservedMicroEur:geo?null:Number(h[metric]??0),reservedCredits:geo?Number(h[metric]??0):null,
      blocked:Number(h.blocked??0),httpError:Number(h.http_error??0),transportError:Number(h.transport_error??0),policyAbort:Number(h.policy_abort??0)};});
  }
  return {request,report,history};
}

export const createGoogleApiGuard=options=>createLedgerGuard({...options,provider:'google'});
export const createGeoapifyApiGuard=options=>createLedgerGuard({...options,provider:'geoapify'});
const guard=createGoogleApiGuard({getPolicy:getLivePolicy,isPolicyEnabled:adminConfigEnabled});
const geoGuard=createGeoapifyApiGuard({getPolicy:getLivePolicy,isPolicyEnabled:adminConfigEnabled});
export const googleApiFetch=(...args)=>{enforceLiveScriptPermission('GOOGLE');return guard.request(...args);};
export const googleApiReport=()=>guard.report();

export const geoapifyApiFetch=(...args)=>{enforceLiveScriptPermission('GEOAPIFY');return geoGuard.request(...args);};
export const geoapifyApiReport=()=>geoGuard.report();
export async function externalApiReport() {
  const [google,geoapify]=await Promise.all([googleApiReport(),geoapifyApiReport()]);
  return {google,geoapify,asOf:new Date().toISOString()};
}

export async function externalApiHistory(days){const [google,geoapify]=await Promise.all([guard.history(days),geoGuard.history(days)]);return {google,geoapify};}
