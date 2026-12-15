// Run with the root of a copy of the published Cloudflare Pages build.
import { readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const root=process.argv[2];
assert(root,'Indicare la cartella della build');
const original='index-turentu-eventi-conteggio.js';
const target='index-turentu-punti-provvisori.js';
let js=readFileSync(join(root,'assets',original),'utf8');
assert.equal(createHash('sha256').update(js).digest('hex'),'77d041eb2f016ce501a753b6f1bef892a85bc91064c06aa8f653da4367e297d6','Build diversa: nessuna modifica');
const html=readFileSync(join(root,'index.html'),'utf8');
assert(html.includes(original));
function replace(a,b){
  assert.equal(js.split(a).length,2,a);
  js=js.replace(a,()=>b);
}
replace('catalogo_fermate:!0','catalogo_fermate:!0,punti_da_confermare:!0');
replace('mn(W)==="privata"&&String(W.id??"").startsWith("priv_")',
 '((mn(W)==="privata"&&String(W.id??"").startsWith("priv_"))||(mn(W)==="popbus"&&W.l1_selezione===true&&W.fermate_catalogo_prenotabili===true&&W.origine_fermata_id&&W.destinazione_fermata_id))');
replace('b?.salita?.nome),l.createElement("br"', 'b?.salita?.nome),b?.salita?.da_confermare?" · Da confermare":"",l.createElement("br"');
replace('b?.discesa?.nome))):l.createElement','b?.discesa?.nome),b?.discesa?.da_confermare?" · Da confermare":"")):l.createElement');
replace('"Scegli i punti di salita e discesa per questa tratta."',
 'o.punti_da_confermare?"Accetto i punti provvisori e la preautorizzazione su carta. La corsa resta in attesa della verifica delle fermate.":"Scegli i punti di salita e discesa per questa tratta."');
replace('type:mn(o)==="condivisa"?"condivisa":"privata",prezzo:j',
 'type:mn(o),...(mn(o)==="popbus"?{origine_fermata_id:o.origine_fermata_id,destinazione_fermata_id:o.destinazione_fermata_id,punti_da_confermare:o.punti_da_confermare===true,evento_id:o.evento_id,evento_tratta:o.evento_tratta,prezzo_massimo_popbus:o.prezzo_massimo_popbus}:{}),prezzo:j');
replace('"Carta autorizzata. La richiesta resta in attesa di conferma."',
 'o.punti_da_confermare?"Carta preautorizzata. La richiesta è in attesa di verifica delle fermate e conferma della corsa.":"Carta autorizzata. La richiesta resta in attesa di conferma."');
replace('"Autorizza l’importo indicato con la tua carta. La richiesta sarà in attesa di conferma."',
 'o.punti_da_confermare?"Preautorizzazione su carta. I punti di incontro sono provvisori. Nessun incasso in questa fase.":"Autorizza l’importo indicato con la tua carta. La richiesta sarà in attesa di conferma."');
writeFileSync(join(root,'assets',target),js,{flag:'wx'});
writeFileSync(join(root,'index.html'),html.replaceAll(original,target));
