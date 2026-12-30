import {blankPolicy} from './api-guard-policy.js';

// This function runs in a protected same-origin page. The preview uses local
// mock data only. Frontend integrations may supply their authenticated fetch
// adapter; this page never asks for a token or stores credentials.
export function mountApiControlCenter(root,{preview=false,initialPolicy,request=null,basePath=null}={}){
  const googleLabels={distance_matrix:'Distance Matrix',directions:'Directions',geocoding:'Geocoding',places_autocomplete:'Places Autocomplete',places_details:'Places Details',places_text_search:'Places Text Search',places_nearby_search:'Places Nearby Search'};
  const geoLabels={autocomplete:'Autocomplete',geocode:'Geocoding',reverse:'Reverse geocoding',route:'Routing'};
  const modules={ncc:'Pianificatore NCC',pixel:'Worker Pixel',backfill:'Backfill',diagnostics:'Diagnostica',mobile:'App mobile (Geo)'};
  const callers=['ncc-routing-matrix','pixel-worker','backfill-geometrie','diagnostic-routing-v3','mobile-geo'];
  const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const eur=v=>Number.isFinite(v)?v.toLocaleString('it-IT',{style:'currency',currency:'EUR'}):'—';
  const int=v=>Number.isFinite(v)?v.toLocaleString('it-IT'):'—';
  const base=preview?'':(basePath??location.pathname.replace(/\/control\/?$/,''));
  const clone=o=>JSON.parse(JSON.stringify(o));
  let state=null,report=null,audit=[],dirty=false,busy=false;
  let mock=preview?{policy:clone(initialPolicy),revision:'1',readOnly:false,capabilities:{dynamicConfig:true,googleDailyUnitCeilings:clone(initialPolicy.google.dailyUnitCaps),googleKeyConfigured:true,geoapifyKeyConfigured:true,geoFallbackEnabled:true,legacyGeoDailyCredits:2500,ceilings:{googleDailyMicroEur:10000000,googleMonthlyMicroEur:100000000,geoDailyCredits:2500,geoMonthlyCredits:75000}}}:null;
  const demoReport={google:{reservedEur:4.82,projectionEur:24.9,day:{authorized_requests:73,'api:distance_matrix:reserved_units':81,'api:directions:reserved_units':15,'api:places_autocomplete:reserved_units':42},month:{reserved_units:1600,blocked:12},historicalScenario:{estimatedEur:0,projectionEur:0}},geoapify:{reservedCredits:3200,projectionCredits:16534,day:{authorized_requests:80},month:{blocked:5}}};
  for(const [provider,rows] of Object.entries({google:[['distance_matrix',150,500,3100000,8],['directions',70,70,880000,2],['places_autocomplete',1030,1030,840000,2]],geoapify:[['route',300,3000,3000,4],['autocomplete',200,200,200,1]]})){
    for(const [name,requests,units,cost,blocked] of rows){
      const k='api:'+name+':',m=demoReport[provider].month;
      m[k+'authorized_requests']=requests;m[k+'reserved_units']=units;
      m[k+(provider==='google'?'reserved_micro_eur':'reserved_credits')]=cost;m[k+'blocked']=blocked;
    }
  }
  async function api(endpoint,options={}){
    if(preview){
      if(endpoint==='/config'&&options.method==='PUT'){
        const data=JSON.parse(options.body),old=clone(mock.policy);
        if(data.expectedRevision!==mock.revision)throw new Error('REVISION_CONFLICT');
        mock={...mock,policy:clone(data.policy),revision:String(Number(mock.revision)+1)};
        audit.unshift({revision:mock.revision,actor:'Anteprima',reason:data.reason,changed_at:new Date().toISOString(),before_policy:old,after_policy:mock.policy});
        return clone(mock);
      }
      if(endpoint==='/config')return clone(mock);
      if(endpoint==='/')return clone(demoReport);
      if(endpoint==='/audit')return {items:clone(audit)};
      if(endpoint.startsWith('/history'))return {google:[],geoapify:[]};
    }
    const response=await (request??((url,opts)=>fetch(url,{credentials:'same-origin',...opts})))(base+endpoint,options);
    if(!response.ok){
      const body=await response.json().catch(()=>({}));
      throw new Error(body.error??'HTTP_'+response.status);
    }
    return response.json();
  }
  const $=s=>root.querySelector(s.startsWith('#')?'#'+CSS.escape(s.slice(1)):s);
  function message(text,error=false){const node=$('#api-message');node.textContent=text;node.className=error?'error':'notice';}
  function metric(r,p){
    const google=p==='google',fmt=google?eur:int;
    const value=google?r.reservedEur:r.reservedCredits;
    const limit=google?state?.policy.google.monthlyMicroEur/1e6:state?.policy.geoapify.monthlyCredits;
    const used=Number.isFinite(value)&&limit>0?Math.round(value/limit*100):null;
    const warn=state?.policy[p].warningPercent??80;
    const badge=used!==null&&used>=warn?'<span class="warning">Soglia di avviso raggiunta</span>':'';
    return '<div class="summary"><div><small>Riservato</small><strong>'+fmt(value)+'</strong></div><div><small>Proiezione</small><strong>'+fmt(google?r.projectionEur:r.projectionCredits)+'</strong></div><div><small>Richieste oggi</small><strong>'+int(r.day?.authorized_requests??0)+'</strong></div><div><small>Blocchi mensili</small><strong>'+int(r.month?.blocked??0)+'</strong></div></div>'+badge+(google&&r.historicalScenario?'<p class="muted">Scenario storico dopo franchigie (4 SKU): '+eur(r.historicalScenario.estimatedEur)+' · proiezione '+eur(r.historicalScenario.projectionEur)+'</p>':'');
  }
  function valueInput(id,v,step='1',max='1000000'){return '<input id="'+id+'" type="number" min="0" max="'+max+'" step="'+step+'" value="'+esc(v??'')+'">';}
  function field(id,label,v,step,max){return '<label>'+label+valueInput(id,v,step,max)+'</label>';}
  function check(id,on,label=''){return '<label class="check"><input id="'+id+'" type="checkbox" '+(on?'checked':'')+'>'+label+'</label>';}
  function section(provider){
    const p=state.policy[provider],g=provider==='google',labels=g?googleLabels:geoLabels;
    const divisor=g?1e6:1,unit=g?'€':'crediti';
    const unitCeilings=state.capabilities?.googleDailyUnitCeilings??p.dailyUnitCaps;
    const rows=Object.entries(labels).map(([k,label])=>'<tr><td>'+esc(label)+'</td><td>'+check(provider+'-enabled-'+k,p.apiEnabled[k],'<span class="sr">Abilita '+esc(label)+'</span>')+'</td>'+
      (g?'<td>'+valueInput(provider+'-rate-'+k,p.rates[k]/1000,'0.001','100000')+'</td>':'')+
      (g?'<td>'+valueInput(provider+'-unitcap-'+k,p.dailyUnitCaps[k],'1',String(unitCeilings[k]))+'</td><td id="google-usage-'+k+'-today">—</td>':'')+
      '<td>'+valueInput(provider+'-cap-'+k,(p.apiCaps[k]??0)/divisor,g?'0.01':'1')+'</td>'+['requests','units','reserved','blocked'].map(metric=>'<td id="'+provider+'-usage-'+k+'-'+metric+'">—</td>').join('')+'</tr>').join('');
    const tags=[...new Set([...callers,...Object.keys(p.callerCaps)])];
    return '<section class="provider"><div class="heading"><h2>'+(g?'Google Maps Platform':'Geoapify')+'</h2>'+check(provider+'-on',p.enabled,'Abilitato')+'</div><div id="'+provider+'-metrics"></div>'+
      '<div class="fields">'+field(provider+'-day','Budget giornaliero ('+unit+')',(g?p.dailyMicroEur:p.dailyCredits)/divisor,g?'0.01':'1')+
      field(provider+'-month','Budget mensile ('+unit+')',(g?p.monthlyMicroEur:p.monthlyCredits)/divisor,g?'0.01':'1')+
      field(provider+'-warning','Avviso al (%)',p.warningPercent,'1','100')+(!g?field(provider+'-plan','Costo fisso piano (€)',p.monthlyPlanMicroEur===null?'':p.monthlyPlanMicroEur/1e6,'0.01'):'')+'</div>'+
      '<h3>API e sottolimiti</h3><div class="scroll"><table><thead><tr><th>API</th><th>Attiva</th>'+(g?'<th>Riserva €/1.000 unità</th><th>Unità max/giorno</th><th>Unità oggi</th>':'')+'<th>Cap mensile ('+unit+')</th><th>Richieste mese</th><th>Unità mese</th><th>Riservato</th><th>Blocchi</th></tr></thead><tbody>'+rows+'</tbody></table></div><p class="muted">Cap monetario 0 = nessun sottolimite aggiuntivo. Unità max/giorno Google 0 = blocco completo. Distance Matrix conta gli elementi, non le chiamate.</p>'+
      '<h3>Autorizzazioni moduli</h3><div class="checks">'+Object.entries(modules).map(([k,v])=>check(provider+'-group-'+k,!p.blockedGroups.includes(k),esc(v))).join('')+'</div>'+
      '<details><summary>Limiti per caller</summary><div class="fields">'+tags.map(k=>field(provider+'-caller-'+k,esc(k),(p.callerCaps[k]??0)/divisor,g?'0.01':'1')).join('')+'</div></details></section>';
  }
  function draw(){
    const caps=state.capabilities??{};
    $('#api-policy').innerHTML=section('google')+section('geoapify');
    $('#api-runtime').textContent=preview?'Dati simulati · nessuna rete':state.readOnly?'Configurazione dinamica non attiva · sola lettura':'Revisione '+state.revision+' · Google key '+(caps.googleKeyConfigured?'configurata':'assente')+' · Geoapify key '+(caps.geoapifyKeyConfigured?'configurata':'assente')+' · fallback '+(caps.geoFallbackEnabled?'abilitato':'disabilitato')+' · tetto legacy Geoapify '+caps.legacyGeoDailyCredits+' crediti/giorno'+(caps.ceilings?' · massimali tecnici Google '+eur(caps.ceilings.googleDailyMicroEur/1e6)+'/giorno, '+eur(caps.ceilings.googleMonthlyMicroEur/1e6)+'/mese; Geoapify '+int(caps.ceilings.geoMonthlyCredits)+' crediti/mese':'');
    $('#api-form').querySelectorAll('input,textarea,button[type=submit]').forEach(n=>n.disabled=state.readOnly||busy);
    updateMetrics();
  }
  function updateMetrics(){
    if(!report||!state)return;
    for(const p of ['google','geoapify']){
      const r=report[p]??{},el=$('#'+p+'-metrics');if(el)el.innerHTML=metric(r,p);
      const month=r.month??{},google=p==='google';
      for(const k of Object.keys(state.policy[p].apiEnabled)){
        const key='api:'+k+':';
        const cells={...(google?{today:int(r.day?.[key+'reserved_units']??0)}:{}),requests:int(month[key+'authorized_requests']??0),units:int(month[key+'reserved_units']??0),
          reserved:google?eur((month[key+'reserved_micro_eur']??0)/1e6):int(month[key+'reserved_credits']??0),blocked:int(month[key+'blocked']??0)};
        for(const [name,value] of Object.entries(cells)){const cell=$('#'+p+'-usage-'+k+'-'+name);if(cell)cell.textContent=value;}
      }
    }
  }
  function readNumber(id,mult=1,nullable=false){
    const v=$('#'+id).value;
    if(v===''&&nullable)return null;
    if(v===''||!Number.isFinite(Number(v))||Number(v)<0)throw new Error('Valore non valido: '+id);
    const n=Math.round(Number(v)*mult);
    if(!Number.isSafeInteger(n))throw new Error('Valore non valido: '+id);
    return n;
  }
  function readPolicy(){
    const out=clone(state.policy);
    for(const provider of ['google','geoapify']){
      const p=out[provider],g=provider==='google',divisor=g?1e6:1;
      p.enabled=$('#'+provider+'-on').checked;
      p.warningPercent=readNumber(provider+'-warning');
      p[g?'dailyMicroEur':'dailyCredits']=readNumber(provider+'-day',divisor);
      p[g?'monthlyMicroEur':'monthlyCredits']=readNumber(provider+'-month',divisor);
      if(!g)p.monthlyPlanMicroEur=readNumber(provider+'-plan',1e6,true);
      p.blockedGroups=Object.keys(modules).filter(k=>!$('#'+provider+'-group-'+k).checked);
      for(const k of Object.keys(p.apiEnabled)){
        p.apiEnabled[k]=$('#'+provider+'-enabled-'+k).checked;
        if(g){
          p.rates[k]=readNumber(provider+'-rate-'+k,1000);
          const raw=$('#'+provider+'-unitcap-'+k).value;
          const unitCap=Number(raw);
          const max=state.capabilities?.googleDailyUnitCeilings?.[k]??initialPolicy.google.dailyUnitCaps[k];
          if(raw===''||!Number.isSafeInteger(unitCap)||unitCap<0||unitCap>max)throw new Error('Limite unità giornaliero non valido: '+k);
          p.dailyUnitCaps[k]=unitCap;
        }
        const cap=readNumber(provider+'-cap-'+k,divisor);
        if(cap)p.apiCaps[k]=cap;else delete p.apiCaps[k];
      }
      for(const k of new Set([...callers,...Object.keys(p.callerCaps)])){
        const cap=readNumber(provider+'-caller-'+k,divisor);
        if(cap)p.callerCaps[k]=cap;else delete p.callerCaps[k];
      }
    }
    return out;
  }
  function showAudit(){
    $('#api-audit').innerHTML=audit.length?audit.map(a=>'<tr><td>'+esc(a.changed_at)+'</td><td>'+esc(a.revision)+'</td><td>'+esc(a.actor)+'</td><td>'+esc(a.reason)+'</td></tr>').join(''):'<tr><td colspan="4" class="muted">Nessuna modifica registrata.</td></tr>';
  }
  async function load({discard=false}={}){
    if(dirty&&!discard){message('Hai modifiche non salvate. Salvale prima di ricaricare.',true);return;}
    try {state=await api('/config');dirty=false;draw();}
    catch(e){message('Configurazione non disponibile: '+e.message,true);return;}
    try{report=await api('/');updateMetrics();}catch(e){message('Contatori non disponibili: '+e.message,true);}
    if(!state.readOnly)try{audit=(await api('/audit')).items;showAudit();}catch(e){message('Registro non disponibile: '+e.message,true);}
  }
  root.innerHTML='<header><div><div class="brand">turentu</div><h1>Centro controllo API</h1></div><div><button id="api-refresh" type="button">Aggiorna</button> <button id="api-export" type="button">CSV 30 giorni</button></div></header>'+
    '<p id="api-runtime" class="muted">Caricamento…</p><p id="api-message" role="status" class="notice">Impostazioni separate dai contatori; modifiche con revisione e registro.</p>'+
    '<form id="api-form"><div id="api-policy"></div><section class="provider"><h2>Salva configurazione</h2><p class="muted">Una modifica non cancella le richieste già in corso né azzera i consumi. Riserva Google lorda; il piano Geoapify e le quote originarie possono essere più restrittivi.</p><div class="fields"><label>Motivo<textarea id="api-reason" minlength="5" maxlength="500" required></textarea></label><label>Digita CONFERMO<input id="api-confirm" required autocomplete="off"></label></div><button type="submit" class="primary">Salva impostazioni</button></section></form>'+
    '<section class="provider"><h2>Registro modifiche</h2><div class="scroll"><table><thead><tr><th>Data</th><th>Rev.</th><th>Admin</th><th>Motivo</th></tr></thead><tbody id="api-audit"></tbody></table></div></section>';
  $('#api-refresh').addEventListener('click',()=>load());
  $('#api-form').addEventListener('input',()=>{dirty=true;});
  $('#api-form').addEventListener('submit',async e=>{
    e.preventDefault();
    if(busy||!state||state.readOnly)return;
    let policy;
    try{policy=readPolicy();}catch(e){message(e.message,true);return;}
    const reason=$('#api-reason').value.trim(),confirmation=$('#api-confirm').value;
    if(reason.length<5||confirmation!=='CONFERMO'){message('Inserisci la motivazione e digita CONFERMO.',true);return;}
    busy=true;$('#api-form').querySelector('button[type=submit]').disabled=true;
    try{
      state=await api('/config',{method:'PUT',headers:{'Content-Type':'application/json','X-API-Guard-Confirm':'yes'},body:JSON.stringify({policy,expectedRevision:state.revision,reason,confirmation})});
      dirty=false;$('#api-reason').value='';$('#api-confirm').value='';message(preview?'Anteprima aggiornata, nessun salvataggio reale.':'Configurazione salvata. Revisione '+state.revision);
      await load({discard:true});
    }catch(e){message('Salvataggio non riuscito: '+e.message+'. Le modifiche restano nel modulo; in caso di conflitto ricarica.',true);}
    finally{busy=false;$('#api-form').querySelectorAll('input,textarea,button[type=submit]').forEach(n=>n.disabled=state?.readOnly??true);}
  });
  $('#api-export').addEventListener('click',async()=>{
    try{
      let blob;
      if(preview)blob=new Blob(['date,provider,observed,authorizedRequests\n2026-12-30,google,true,245\n'],{type:'text/csv'});
      else{const response=await (request??((u,o)=>fetch(u,{credentials:'same-origin',...o})))(base+'/history.csv?days=30',{});if(!response.ok)throw new Error('HTTP_'+response.status);blob=await response.blob();}
      const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='turentu-api-history.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(e){message('Esportazione non riuscita: '+e.message,true);}
  });
  load();
  const timer=setInterval(async()=>{if(!root.isConnected){clearInterval(timer);return;}try{report=await api('/');updateMetrics();}catch{/* preserve current view, manual refresh available */}},15000);
  return ()=>clearInterval(timer);
}

export function renderControlCenter({nonce='preview',preview=false}={}){
  const policy=blankPolicy();
  if(preview){
    for(const p of [policy.google,policy.geoapify]){p.enabled=true;p.blockedGroups=['backfill','diagnostics'];for(const k of Object.keys(p.apiEnabled))p.apiEnabled[k]=true;}
    Object.assign(policy.google,{dailyMicroEur:1e6,monthlyMicroEur:20e6,rates:{distance_matrix:5000,directions:5000,geocoding:5000,places_autocomplete:3000,places_details:20000,places_text_search:30000,places_nearby_search:30000},callerCaps:{'ncc-routing-matrix':5e6,'pixel-worker':5e6}});
    Object.assign(policy.geoapify,{dailyCredits:2500,monthlyCredits:75000});
  }
  const json=JSON.stringify(policy).replace(/</g,'\\u003c');
  const script='('+mountApiControlCenter.toString()+')(document.getElementById("app"),{preview:'+JSON.stringify(preview)+',initialPolicy:'+json+'});';
  return '<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Turentu | Centro controllo API</title><style>'+
  '*{box-sizing:border-box}body{margin:0;background:#f4f5f7;color:#23262e;font:15px system-ui,sans-serif}main{max-width:1180px;margin:auto;padding:28px 20px 60px}header,.heading{display:flex;align-items:center;justify-content:space-between;gap:12px}header{border-bottom:1px solid #dadee6;padding-bottom:18px}h1{font-size:27px;margin:0}h2{font-size:20px;margin:0}h3{font-size:15px;margin-top:22px}.brand{color:#ff3036;font-size:21px;font-weight:850}.provider{padding:22px;margin-top:18px;border:1px solid #e0e3e9;background:white;border-radius:12px}.summary,.fields{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:16px 0}.summary>div{background:#f6f7f9;padding:14px;border-radius:8px}.summary small{display:block;color:#656a76}.summary strong{font-size:23px;margin-top:6px;display:block;font-variant-numeric:tabular-nums}label{display:block;font-size:13px;font-weight:600}input:not([type=checkbox]),textarea{width:100%;margin-top:5px;border:1px solid #cdd1da;padding:9px;border-radius:6px;background:white;color:#23262e;font:inherit}textarea{min-height:60px}.check{display:flex;gap:8px;align-items:center;font-size:14px}input[type=checkbox]{accent-color:#ff3036;width:18px;height:18px}.checks{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}button{padding:10px 14px;border-radius:7px;border:1px solid #cfd3dc;background:white;color:#23262e;font-weight:650;cursor:pointer}button.primary{background:#ff3036;border-color:#ff3036;color:white}button:disabled,input:disabled{opacity:.55;cursor:not-allowed}.muted{color:#666d79;font-size:13px}.notice,.error,.warning{padding:10px 12px;border-left:3px solid #ff3036;background:#fff}.warning{border-color:#d97706;color:#92400e;background:#fff7e6}.error{color:#ab191d}.scroll{overflow:auto}table{width:100%;border-collapse:collapse;min-width:850px}th,td{text-align:left;padding:9px;border-bottom:1px solid #e4e6eb}th{font-size:12px;background:#f5f6f8;color:#606571}td input[type=number]{max-width:150px;margin:0}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}details{margin-top:18px}summary{cursor:pointer;font-weight:600}@media(max-width:720px){.summary,.fields,.checks{grid-template-columns:repeat(2,minmax(0,1fr))}.provider{padding:12px}main{padding:15px 10px}.summary strong{font-size:19px}header{align-items:flex-start}}'+
  '</style></head><body><main id="app"></main><script nonce="'+nonce+'">'+script+'</script></body></html>';
}
