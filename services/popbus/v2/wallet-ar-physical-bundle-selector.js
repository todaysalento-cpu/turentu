// Deterministic two-cycle selection, only isolated Wallet TEST pipeline.
export function walletArCycleEligible(ids,registry,walletIds){
 const s=new Set(ids.map(Number));if(!ids.length||s.size!==ids.length||ids.some(id=>registry.esclusiIds.map(Number).includes(Number(id))))return false;
 return registry.arPairs.every(p=>s.has(Number(p.andata))===s.has(Number(p.ritorno))||(walletIds.has(Number(p.andata))&&walletIds.has(Number(p.ritorno))));
}
function complete(ids,registry){const s=new Set(ids);return ids.length===s.size&&registry.arPairs.every(p=>s.has(Number(p.andata))===s.has(Number(p.ritorno)));}
export function selectWalletArPhysicalBundle(cycles,registry,walletIds){
 const best=[];
 for(let i=0;i<cycles.length;i++){
  const a=cycles[i],ids=a.richiestaIds.map(Number);
  if(!walletArCycleEligible(ids,registry,walletIds))continue;
  if(complete(ids,registry)){best.push({cicli:[a],ids,margin:Number(a.economia.centesimi.margine)});continue;}
  for(let j=i+1;j<cycles.length;j++){
    const b=cycles[j],other=b.richiestaIds.map(Number);
    if(!walletArCycleEligible(other,registry,walletIds)||complete(other,registry))continue;
    if(Number(a.vehicleId)===Number(b.vehicleId)&&Number(a.partenzaBase)<Number(b.ritornoBase)&&Number(b.partenzaBase)<Number(a.ritornoBase))continue;
    const all=[...ids,...other];if(complete(all,registry))best.push({cicli:[a,b],ids:all,margin:Number(a.economia.centesimi.margine)+Number(b.economia.centesimi.margine)});
  }
 }
 best.sort((a,b)=>b.ids.length-a.ids.length||b.margin-a.margin||a.cicli.length-b.cicli.length);
 return best[0]?.cicli??[];
}
