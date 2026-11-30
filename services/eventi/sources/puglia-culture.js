import {load} from 'cheerio';
import {giornoItaliano,giornoValido,leggiFonte,riepilogaAnteprima,daVerificare} from './event-preview.js';
import {convertiOraItaliana} from '../event-datetime.service.js';

const URL_CARTELLONE='https://www.pugliaculture.it/ricerca-eventi/?pagina_corrente=circuito';
const mesi='gen feb mar apr mag giu lug ago set ott nov dic'.split(' ');
const pulisci=valore=>valore.replace(/\s+/g,' ').trim();

export function preparaAnteprimaPugliaCulture(html,{limite=1000,adesso=new Date()}={}) {
    const $=load(html);
    const schede=$('.event-details').filter((_,e)=>$(e).find('a.title_event').length>0);
    if(!schede.length) throw new Error('CARTELLONE_PUGLIA_CULTURE_NON_RICONOSCIUTO');
    const oggi=giornoItaliano(adesso);
    let nonInterpretate=0;
    const candidati=new Map();
    for(const scheda of schede){
        const card=$(scheda);
        const link=card.find('a.title_event').first();
        const titolo=pulisci(link.text());
        const href=link.attr('href');
        if(!href||!titolo){nonInterpretate++;continue;}
        const url=new URL(href,URL_CARTELLONE);
        if(url.origin!==new URL(URL_CARTELLONE).origin||!url.pathname.startsWith('/evento/')){
            nonInterpretate++;
            continue;
        }
        const teatro=card.find('.event-teatro a[href*="/teatro/"]').first();
        const sede=pulisci(teatro.text())||null;
        const comune=pulisci(card.find('.event-teatro a[href*="/circuito/"]').first().text())||null;
        const categoria=pulisci(card.find('a[href*="/categoria/"]').last().text())||null;
        const date=card.find('.event-dates .data_event_single');
        if(!date.length) nonInterpretate++;
        for(const nodo of date){
            const testo=$(nodo).html()?.replace(/<br\s*\/?\s*>/gi,' ')??'';
            const valore=pulisci(load(testo).text());
            const m=valore.match(/\b(\d{1,2})\s+([a-z]{3})\.?\s+(20\d{2})\b/i);
            const giorno=m&&giornoValido(m[3],mesi.indexOf(m[2].toLowerCase())+1,m[1]);
            if(!giorno){nonInterpretate++;continue;}
            if(giorno<oggi) continue;
            const ora=valore.match(/\bH\s*:\s*([01]\d|2[0-3]):([0-5]\d)\b/i)?.slice(1).join(':')??null;
            let inizio=null;
            if(ora){
                try{inizio=convertiOraItaliana(giorno,ora);}catch{}
            }
            const ref=[url.pathname,teatro.attr('href')??sede??'',comune??'',giorno,ora??''].join('|');
            const candidato={ref,titolo,giorno,ora,inizio,comune,sede,categoria,url:url.href};
            candidati.set(ref,{...candidato,esito:'DA_VERIFICARE',dati_da_verificare:daVerificare({...candidato,ora:inizio?ora:null})});
        }
    }
    return riepilogaAnteprima('puglia-culture',[...candidati.values()],limite,{schede:schede.length,non_interpretate:nonInterpretate});
}

export async function anteprimaPugliaCulture({fetchFonte,...opzioni}={}) {
    return preparaAnteprimaPugliaCulture(await leggiFonte(URL_CARTELLONE,fetchFonte),opzioni);
}
