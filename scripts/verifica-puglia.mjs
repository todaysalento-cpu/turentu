// Solo ricerche pubbliche, nessuna prenotazione.
const api='https://api.turentu.com/';
const h=await fetch(api,{signal:AbortSignal.timeout(20000)});
console.log('Versione',h.headers.get('x-turentu-commit'));
const date=new Date(Date.now()+4*86400000);
date.setUTCHours(9,0,0,0);
const points={Tiggiano:{lat:39.903,lon:18.366},Tricase:{lat:39.9302065,lon:18.3584374},Lecce:{lat:40.3522,lon:18.1755}};
for(const [a,b,level] of [['Tiggiano','Tricase','L1'],['Tricase','Lecce','L2'],['Lecce','Tricase','L2']]){
 const result=await fetch(api+'api/search',{method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(60000),
 body:JSON.stringify({localitaOrigine:a,localitaDestinazione:b,coord:points[a],coordDest:points[b],start_datetime:date.toISOString(),posti_richiesti:1,catalogo_fermate:true,punti_da_confermare:true,livelli_v3:true})});
 const data=await result.json().catch(()=>null);
 const offers=Array.isArray(data)?data.filter(v=>v.tipo==='pop-bus'):[];
 console.log(a,b,result.status,offers.map(v=>[v.classe,v.livello_popbus,v.stato_territoriale,v.fermate_pixel_popbus?.salita?.nome,v.fermate_pixel_popbus?.discesa?.nome]));
 if(!result.ok||!offers.some(x=>x.livello_popbus===level))process.exitCode=1;
}
