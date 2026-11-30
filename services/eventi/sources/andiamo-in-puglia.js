import {giornoItaliano,giornoValido,leggiFonte,riepilogaAnteprima,daVerificare} from './event-preview.js';
import {convertiOraItaliana} from '../event-datetime.service.js';

const FEED='https://andiamoinpuglia.it/feed/eventi.ics';
const orologio=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Rome',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const decodifica=valore=>valore?.replace(/\\([nN,;\\])/g,(_,c)=>c.toLowerCase()==='n'?'\n':c).trim();

function campo(blocco,nome) {
    const m=blocco.match(new RegExp('^'+nome+'(;[^:\\n]*)?:(.*)$','im'));
    return m?{parametri:m[1]??'',valore:m[2].trim()}:null;
}

function leggiData(campoData) {
    const m=campoData?.valore.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
    if(!m) return null;
    const [,anno,mese,giorno,ore,minuti,secondi,utc]=m;
    const data=giornoValido(anno,mese,giorno);
    if(!data) return null;
    if(!ore) return {giorno:data,ora:null,inizio:null};
    if(+ore>23||+minuti>59||+secondi>59) return null;
    const ora=`${ore}:${minuti}`;
    if(utc){
        const istante=new Date(`${data}T${ora}:${secondi}Z`);
        return {giorno:giornoItaliano(istante),ora:orologio.format(istante),inizio:istante.toISOString()};
    }
    if(!/(?:^|;)TZID="?Europe\/Rome"?(?:;|$)/i.test(campoData.parametri)) return {giorno:data,ora:null,inizio:null};
    try {
        const inizio=new Date(convertiOraItaliana(data,ora));
        inizio.setUTCSeconds(+secondi);
        return {giorno:data,ora,inizio:inizio.toISOString()};
    } catch {
        return {giorno:data,ora:null,inizio:null};
    }
}

export function preparaAnteprimaAndiamo(contenuto,{limite=1000,adesso=new Date()}={}) {
    const ics=contenuto.replace(/^\uFEFF/,'').replace(/\r?\n[ \t]/g,'').replace(/\r\n/g,'\n');
    if(!/^BEGIN:VCALENDAR\n/i.test(ics)||!/^END:VCALENDAR\s*$/im.test(ics)) throw new Error('CALENDARIO_NON_VALIDO');
    const oggi=giornoItaliano(adesso);
    const elementi=[...ics.matchAll(/^BEGIN:VEVENT\n([\s\S]*?)^END:VEVENT\s*$/gim)];
    const candidati=new Map();
    let nonInterpretati=0;
    for(const [,blocco] of elementi){
        const uid= campo(blocco,'UID')?.valore;
        const titolo=decodifica(campo(blocco,'SUMMARY')?.valore);
        const data=leggiData(campo(blocco,'DTSTART'));
        if(!uid||!titolo||!data||campo(blocco,'RRULE')||campo(blocco,'RDATE')){
            nonInterpretati++;
            continue;
        }
        if(data.giorno<oggi||campo(blocco,'STATUS')?.valore.toUpperCase()==='CANCELLED') continue;
        const sede=decodifica(campo(blocco,'LOCATION')?.valore)||null;
        const parti=sede?.split(',').map(s=>s.trim());
        const localita=parti?.at(-1)?.match(/^(.+)\s+\((BA|BT|BR|FG|LE|TA)\)$/u);
        const replica=campo(blocco,'RECURRENCE-ID')?.valore;
        const ref=replica?`${uid}:${replica}`:uid;
        const candidato={ref,titolo,...data,sede,comune:localita?.[1]??null,provincia:localita?.[2]??null,
            url:campo(blocco,'URL')?.valore??null,categoria:decodifica(campo(blocco,'CATEGORIES')?.valore)??null};
        candidati.set(ref,{...candidato,esito:'DA_VERIFICARE',dati_da_verificare:daVerificare(candidato)});
    }
    return riepilogaAnteprima('andiamo-in-puglia',[...candidati.values()],limite,{letti:elementi.length,non_interpretati:nonInterpretati});
}

export async function anteprimaAndiamoInPuglia({fetchFonte,...opzioni}={}) {
    return preparaAnteprimaAndiamo(await leggiFonte(FEED,fetchFonte),opzioni);
}
