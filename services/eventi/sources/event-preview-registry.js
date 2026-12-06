import {anteprimaTaccoDiBacco} from './tacco-di-bacco.js';
import {anteprimaUnpliPuglia} from './unpli-puglia.js';
import {anteprimaAndiamoInPuglia} from './andiamo-in-puglia.js';
import {anteprimaPugliaCulture} from './puglia-culture.js';

const fonti = new Map([
    ['unpli-puglia',{limite:25,leggi:anteprimaUnpliPuglia}],
    ['andiamo-in-puglia',{limite:1000,leggi:anteprimaAndiamoInPuglia}],
    ['puglia-culture',{limite:1000,leggi:anteprimaPugliaCulture}],
    ['tacco-di-bacco',{limite:25,leggi:anteprimaTaccoDiBacco}]
]);

export function fonteAnteprimaDisponibile(fonte) {
    return fonti.has(fonte);
}

export async function leggiAnteprimaEventi(fonte,{limite}={}) {
    if(fonte==='tutte') return Promise.all([...fonti.keys()].map(nome=>leggiAnteprimaEventi(nome,{limite})));
    const scelta=fonti.get(fonte);
    if(!scelta) throw new Error('FONTE_NON_DISPONIBILE');
    return scelta.leggi({limite:limite??scelta.limite});
}
