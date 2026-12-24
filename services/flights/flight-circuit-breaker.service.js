export function createFlightCircuitBreaker({failureThreshold=3,cooldownMs=60000,rateLimitCooldownMs=120000,authCooldownMs=300000,clock=Date.now}={}) {
 let failures=0,openUntil=0,probeRunning=false,generation=0,reason=null;
 function getState(){return !openUntil?'closed':clock()<openUntil?'open':'half_open';}
 function getRetryAfterSeconds(){return Math.max(0,Math.ceil((openUntil-clock())/1000));}
 function open(ms,r){generation++;openUntil=clock()+ms;reason=r||null;}
 async function execute(operation){
  const state=getState();if(state==='open'||(state==='half_open'&&probeRunning)){
   throw Object.assign(new Error('FLIGHT_CIRCUIT_OPEN'),{code:'FLIGHT_CIRCUIT_OPEN',retryAfterSeconds:Math.max(1,getRetryAfterSeconds()),providerReason:reason});
  }
  const probe=state==='half_open',epoch=generation;if(probe)probeRunning=true;
  try{const result=await operation();if(epoch===generation){failures=0;openUntil=0;reason=null;}return result;}
  catch(error){
   if(epoch===generation){
    if(error.status===401||error.status===403)open(authCooldownMs,null);
    else if(error.status===429){const advised=Number.isSafeInteger(error.retryAfterSeconds)&&error.retryAfterSeconds>=0?error.retryAfterSeconds*1000:0;
      open(Math.max(rateLimitCooldownMs,advised),error.providerReason||'OAG_RATE_OR_QUOTA');error.retryAfterSeconds=getRetryAfterSeconds();}
    else if(error.status>=500||['OAG_TIMEOUT','OAG_NETWORK_ERROR','OAG_INVALID_JSON','OAG_INVALID_RESPONSE','OAG_INVALID_PAGING'].includes(error.code)){
      failures++;if(probe||failures>=failureThreshold)open(cooldownMs,null);}
   }throw error;
  }finally{if(probe)probeRunning=false;}
 }
 return {execute,getState,getRetryAfterSeconds};
}
