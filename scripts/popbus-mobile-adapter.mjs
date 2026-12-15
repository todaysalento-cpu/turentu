// React Native. Pass the original quote through without rewriting the authoritative pair.
export const ricercaPopbus = form => ({...form,catalogo_fermate:true,punti_da_confermare:true});
export function riepilogoPunti(slot) {
  const {salita,discesa}=slot.fermate_pixel_popbus ?? {};
  if (!salita?.nome || !discesa?.nome) throw Error('Ripeti la ricerca delle fermate');
  const label=p=>p.nome+(p.da_confermare?' · Da confermare':'');
  return [label(salita),label(discesa),slot.punti_da_confermare?
    'Accetto i punti provvisori e la preautorizzazione su carta. La corsa resta in attesa di verifica.':
    'Confermo i punti di salita e discesa.'].join('\n');
}
export function selezionePopbus(slot,accettata) {
  if (accettata!==true || !slot.fermate_catalogo_prenotabili ||
      !slot.origine_fermata_id || !slot.destinazione_fermata_id) throw Error('Conferma i punti di incontro');
  return {origine_fermata_id:slot.origine_fermata_id,destinazione_fermata_id:slot.destinazione_fermata_id,
    punti_da_confermare:slot.punti_da_confermare===true,evento_id:slot.evento_id,
    evento_tratta:slot.evento_tratta,prezzo_massimo_popbus:slot.prezzo_massimo_popbus};
}
export function esitoPopbus(slot,intent) {
  if (!['RequiresCapture','requires_capture'].includes(intent?.status)) return 'Autorizzazione da verificare';
  return slot.punti_da_confermare ? 'Carta preautorizzata. Fermate da verificare. Corsa in attesa di conferma.' :
    'Carta preautorizzata. Corsa in attesa di conferma.';
}
