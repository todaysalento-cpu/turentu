const next = {ricevuto:['confermato','annullato'],confermato:['in_produzione','pronto','annullato'],in_produzione:['pronto'],pronto:['in_consegna','completato'],in_consegna:['completato'],completato:[],annullato:[]};
export const productionRoles = ['titolare','responsabile','produzione'];
export const deliveryRoles = ['titolare','responsabile','consegne'];
export function canTransition(role,from,to,mode,paid=false){
 if(!next[from]?.includes(to))return false;
 if(to==='annullato'&&paid)return false;
 if(to==='in_consegna'&&mode==='ritiro')return false;
 if(from==='pronto'&&to==='completato'&&mode!=='ritiro')return false;
 if(['titolare','responsabile'].includes(role))return true;
 if(role==='produzione')return ['in_produzione','pronto'].includes(to);
 return role==='consegne'&&['in_consegna','completato'].includes(to);
}
export const deliveryState = state => ({pronto:'pronto',in_consegna:'in_transito',completato:'consegnato'})[state]||'da_preparare';
