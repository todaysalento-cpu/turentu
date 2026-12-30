const esc=s=>String(s??'').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
const num=v=>typeof v==='number'&&Number.isFinite(v)?v:null;
const integer=v=>num(v)===null?'—':Math.round(v).toLocaleString('it-IT');
const euro=v=>num(v)===null?'—':v.toLocaleString('it-IT',{style:'currency',currency:'EUR'});
const fmt=(v,unit)=>num(v)===null?'—':unit==='EUR'?euro(v):integer(v)+' crediti';
const pct=(used,max)=>num(max)!==null&&max>0?Math.max(0,Math.min(100,(num(used)??0)*100/max)):0;
const labels={distance_matrix:'Distance Matrix',directions:'Directions',geocoding:'Geocoding',places_autocomplete:'Places Autocomplete',places_details:'Places Details',places_text_search:'Places Text Search',places_nearby_search:'Places Nearby Search',autocomplete:'Autocomplete',geocode:'Geocoding',reverse:'Reverse geocoding',route:'Routing'};
function breakdown(month,prefix,metric,unit){
  const groups=new Map();
  for(const [key,value] of Object.entries(month??{})){
    const parts=key.split(':');
    if(parts.length!==3||parts[0]!==prefix)continue;
    const [,name,field]=parts;
    if(!groups.has(name))groups.set(name,{});
    groups.get(name)[field]=num(value)??0;
  }
  return [...groups].sort((a,b)=>(b[1][metric]??0)-(a[1][metric]??0)).map(([name,v])=>
    '<tr><td>'+esc(labels[name]??name)+'</td><td>'+integer(v.authorized_requests??0)+'</td><td>'+integer(v.reserved_units??0)+'</td><td>'+fmt((v[metric]??0)/(unit==='EUR'?1000000:1),unit)+'</td><td>'+integer(v.blocked??0)+'</td></tr>').join('')||
    '<tr><td colspan="5" class="muted">Nessun consumo registrato.</td></tr>';
}
function panel(name,r,unit){
  const google=unit==='EUR',budget=google?r.budgetMonthlyEur:r.budgetMonthlyCredits;
  const spent=google?r.reservedEur:r.reservedCredits,projection=google?r.projectionEur:r.projectionCredits;
  const m=r.month??{}, d=r.day??{};
  const metric=google?'reserved_micro_eur':'reserved_credits';
  const table=(title,prefix)=>'<section class="table"><h3>'+title+'</h3><div class="scroll"><table><thead><tr><th>Nome</th><th>Richieste autorizzate</th><th>Unità riservate</th><th>'+ (google?'Stima lorda':'Crediti') +'</th><th>Bloccate</th></tr></thead><tbody>'+breakdown(m,prefix,metric,unit)+'</tbody></table></div></section>';
  return '<article><div class="heading"><h2>'+esc(name)+'</h2><span class="status">'+esc(r.mode==='enforce'?'Protezione richiesta':'Non attivo')+'</span></div>'+
    '<div class="metrics"><section><small>Riservato nel mese</small><strong>'+fmt(spent,unit)+'</strong></section><section><small>Budget mensile</small><strong>'+fmt(budget,unit)+'</strong></section><section><small>Proiezione lineare</small><strong>'+fmt(projection,unit)+'</strong></section><section><small>Richieste autorizzate oggi</small><strong>'+integer(d.authorized_requests??0)+'</strong></section></div>'+
    '<div class="progress"><div style="width:'+pct(spent,budget).toFixed(2)+'%"></div></div><p class="muted">Periodo '+esc(r.period?.month??'—')+' · '+integer(r.observedDays)+' giorni osservati · '+integer(m.blocked??0)+' blocchi di budget · '+integer(m.http_error??0)+' errori HTTP · '+integer(m.transport_error??0)+' errori trasporto</p>'+
    (google&&r.historicalScenario?'<p><b>Scenario storico dopo franchigie (4 SKU): '+euro(r.historicalScenario.estimatedEur)+' · Proiezione '+euro(r.historicalScenario.projectionEur)+'</b><br><span class="muted">Tariffe effettive di novembre 2026, solo quattro SKU, ipotesi di franchigie integralmente disponibili e nessun consumo precedente. Non usato per autorizzare richieste.</span></p>':'')+
    (!google?'<p>Piano mensile dichiarato: <b>'+euro(r.monthlyPlanEur)+'</b> · Il costo degli eventuali extra non è stimato.</p>':'')+
    table('Consumi per API','api')+table('Moduli chiamanti','caller')+table('Servizi di origine','source')+'</article>';
}
export function renderApiMonitor(report,{preview=false}={}){
  return '<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Turentu | Monitor API</title><style>'+
    ' *{box-sizing:border-box}body{margin:0;background:#f5f6f8;color:#20232b;font:15px system-ui,sans-serif}main{max-width:1180px;margin:auto;padding:28px 20px 60px}header{display:flex;align-items:center;justify-content:space-between;gap:12px;border-bottom:1px solid #e1e4ea;padding-bottom:18px;margin-bottom:20px}h1{font-size:28px;margin:0}h2{font-size:21px;margin:0}h3{font-size:15px;margin:16px 0 8px}article{background:white;border:1px solid #e1e4ea;border-radius:14px;padding:22px;margin-top:18px}.heading{display:flex;justify-content:space-between;align-items:center;gap:8px}.status{border:1px solid #e0e2e8;padding:5px 9px;border-radius:6px;color:#444;font-size:12px}.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:18px 0}.metrics section{background:#f6f7f9;border-radius:9px;padding:12px}.metrics small{display:block;color:#595d68}.metrics strong{font-size:23px;margin-top:6px;display:block;font-variant-numeric:tabular-nums}.progress{height:8px;border-radius:9px;background:#ededf0;overflow:hidden}.progress div{height:100%;background:#ff3036}.muted{color:#626671;font-size:13px}.scroll{overflow:auto}table{width:100%;border-collapse:collapse;min-width:520px}td,th{padding:10px;border-bottom:1px solid #eceef2;text-align:right;font-variant-numeric:tabular-nums}th{font-size:12px;color:#565c65;background:#f7f8fa}td:first-child,th:first-child{text-align:left}.notice{border-left:4px solid #ff3036;padding:10px 12px;background:white;margin:15px 0}.brand{color:#ff3036;font-weight:850;font-size:20px}@media(max-width:720px){.metrics{grid-template-columns:repeat(2,1fr)}article{padding:12px}main{padding:15px 10px}.metrics strong{font-size:19px}}'+
    '</style></head><body><main><header><div><div class="brand">turentu</div><h1>Monitor API</h1></div><small>'+esc(preview?'Anteprima dimostrativa':report.asOf??'')+'</small></header>'+
    '<div class="notice">'+(preview?'Dati simulati, non collegati alla produzione. ':'')+'Le riserve Google sono stime lorde prudenziali, senza franchigie o rimborsi. I crediti Geoapify sono contabilizzati separatamente. La proiezione non è una fattura.</div>'+
    panel('Google Maps Platform',report.google,'EUR')+panel('Geoapify',report.geoapify,'credits')+
    '</main></body></html>';
}
