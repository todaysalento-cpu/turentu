// Deliberately sealed off until runtime and mobile validation are complete.
// No environment variable may enable this draft.
export const popbusWalletReady = () => false;
export function isL2WalletQuote(quote){
 return quote?.tipo==='pop-bus' && /^virtual_pop_catalogo_[0-9a-f]{16}_(standard|express|saver)$/.test(String(quote.id))
   && quote.livello_popbus==='L2' && quote.evento_id==null && quote.corsa_id==null
   && quote.fermate_catalogo_prenotabili===true && quote.punti_da_confermare===true;
}
