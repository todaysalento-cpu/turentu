import {load} from 'cheerio';
import {daVerificare, giornoItaliano, giornoValido, leggiFonte, riepilogaAnteprima} from './event-preview.js';

const AGENDA = 'https://iltaccodibacco.it/puglia/';
const SORGENTE = 'tacco-di-bacco';
const ORA_ITALIANA = new Intl.DateTimeFormat('it-IT', {
    timeZone:'Europe/Rome', hour:'2-digit', minute:'2-digit', hourCycle:'h23'
});

function pianificazione(value) {
    if (typeof value !== 'string') return null;
    const m = value.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:T(\d{2}):?(\d{2})(?::?\d{2})?(Z|[+-]\d{2}:?\d{2})?)?$/);
    if (!m) return null;
    const [, anno, mese, giorno, ore, minuti, fuso] = m;
    const data = giornoValido(anno, mese, giorno);
    if (!data || Number(ore)>23 || Number(minuti)>59) return null;
    if (!ore) return {giorno:data, ora:null};
    const ora = ore+':'+minuti;
    if (!fuso) return {giorno:data, ora};
    const istante = new Date(data+'T'+ora+':00'+fuso);
    return Number.isFinite(istante.getTime())
        ? {giorno:giornoItaliano(istante), ora:ORA_ITALIANA.format(istante)} : null;
}

function eventiStrutturati(value) {
    if (Array.isArray(value)) return value.flatMap(eventiStrutturati);
    if (!value || typeof value !== 'object') return [];
    if (value['@graph']) return eventiStrutturati(value['@graph']);
    const tipi = [value['@type']].flat();
    return tipi.some(tipo=>typeof tipo==='string' && tipo.endsWith('Event')) ? [value] : [];
}

function testoScheda(html) {
    const $ = load(html ?? '', {}, false);
    return $.text().replace(/\s+/gu, ' ').trim();
}

const categorie = new Map([
    ['musicevent','musica'], ['concerti','musica'], ['classica e lirica','musica'],
    ['jazz e dintorni','musica'], ['vita notturna','musica'],
    ['theaterevent','teatro'], ['teatro','teatro'], ['musical','teatro'],
    ['cabaret & comedy','teatro'], ['danza e balletto','teatro'],
    ['screeningevent','cinema'], ['cinema','cinema'],
    ['sportsevent','Sport'], ['eventi sportivi','Sport'],
    ['foodevent','enogastronomia'], ['enogastronomia','enogastronomia'],
    ['exhibitionevent','arte'], ['arte e fotografia','arte'],
    ['festival','festival'], ['escursioni','esperienze'],
    ['laboratori e workshop','esperienze'], ['mercatini','tradizioni']
]);

function categoriaScheda($, evento) {
    for (const valore of [evento?.category, evento?.genre, evento?.['@type']].flat()) {
        if (typeof valore !== 'string') continue;
        const categoria = categorie.get(testoScheda(valore).split('/').at(-1).toLowerCase());
        if (categoria) return categoria;
    }
    const elementi = $('h1, img[alt]').toArray();
    const inizio = elementi.findIndex(elemento => elemento.name==='h1');
    const etichetteAccessorie = new Set(['eventi per bambini','pet friendly','beneficenza']);
    for (const elemento of elementi.slice(inizio+1, inizio+6)) {
        if (inizio<0 || elemento.name!=='img') break;
        const etichetta = testoScheda($(elemento).attr('alt')).toLowerCase();
        if (categorie.has(etichetta)) return categorie.get(etichetta);
        if (!etichetteAccessorie.has(etichetta)) break;
    }
    return 'altro';
}

function oraRiepilogo($) {
    const corpo = $('body').clone();
    corpo.find('script, style, noscript').remove();
    corpo.find('br, div, p, li, tr, td, section').after('\n');
    const righe = corpo.text().split(/\r?\n/).map(riga => riga.trim()).filter(Boolean);
    const orari = new Set();
    for (let i=0; i<righe.length-1; i++) {
        const ora = righe[i].match(/^ore\s+([01]?\d|2[0-3])[:.]([0-5]\d)$/iu);
        if (ora && /^ingresso\b/iu.test(righe[i+1])) {
            orari.add(ora[1].padStart(2,'0')+':'+ora[2]);
        }
    }
    return orari.size===1 ? [...orari][0] : null;
}

function calendarioSingolo(ics) {
    // Una ricorrenza o un intervallo di più giorni richiede le singole repliche.
    const testo = ics.replace(/\r?\n[ \t]/g, '');
    const schede = [...testo.matchAll(/^BEGIN:VEVENT\r?$\n([\s\S]*?)^END:VEVENT\r?$/gm)];
    if (schede.length!==1) return null;
    const righe = schede[0][1].split(/\r?\n/);
    if (righe.some(r=>/^(RRULE|RDATE|EXDATE|RECURRENCE-ID)[;:]/i.test(r))) return null;
    const inizio = righe.find(r=>/^DTSTART(?::|;TZID=Europe\/Rome:|;VALUE=DATE:)/i.test(r));
    const fine = righe.find(r=>/^DTEND[;:]/i.test(r));
    const data = pianificazione(inizio?.split(':')[1]);
    return data && (!fine || pianificazione(fine.split(':')[1])?.giorno===data.giorno) ? data : null;
}

export function datiAgendaTacco(agenda) {
    const dati = new Map();
    const clean = v => (v ?? '').replace(/\s+/gu,' ').trim();
    for (const el of agenda('.featured-center, .regular-center').toArray()) {
        const box = agenda(el), link = box.find('.titolo h2 a').first();
        const href = link.attr('href');
        if (!href || !URL.canParse(href, AGENDA)) continue;
        const url = new URL(href, AGENDA);
        const id = url.pathname.match(/^\/puglia\/eventi\/(\d+)\.html$/)?.[1];
        if (!id || url.origin !== new URL(AGENDA).origin) continue;
        const luogo = box.find('.evento-data').first();
        const sede = clean(luogo.find('a').first().text()) || null;
        const comuneNode = luogo.clone(); comuneNode.find('a, span').remove();
        const comune = clean(comuneNode.text()) || null;
        const periodo = clean(box.find('.testa').first().text());
        const m = periodo.match(/^(?:lunedì|martedì|mercoledì|giovedì|venerdì|sabato|domenica)\s+(\d{1,2})\s+(\p{L}+)\s+(\d{4})$/iu);
        const mesi = ['gennaio','febbraio','marzo','aprile','maggio','giugno','luglio','agosto','settembre','ottobre','novembre','dicembre'];
        const mese = m ? mesi.indexOf(m[2].toLowerCase())+1 : 0;
        const giorno = mese ? giornoValido(m[3],String(mese).padStart(2,'0'),m[1].padStart(2,'0')) : null;
        const categoria = box.find('.tdb-attributi img[alt]').toArray().map(e=>categorie.get(clean(agenda(e).attr('alt')).toLowerCase())).find(Boolean) || 'altro';
        const src = box.find('.evento-img img').first().attr('src');
        let immagine = null;
        if (src && URL.canParse(src,AGENDA)) { const u=new URL(src,AGENDA); if(u.origin===new URL(AGENDA).origin && !u.username && !u.password && u.pathname.startsWith('/img_eventi/')) immagine=u.href; }
        const item = {titolo:clean(link.text()),comune,sede,periodo,giorno,categoria,immagine};
        if (!dati.has(id)) dati.set(id,item);
    }
    return dati;
}

// Only explicit schedules, never expand a generic date interval.
export function sessioniEspliciteTacco($, evento) {
 const start=pianificazione(evento?.startDate), end=pianificazione(evento?.endDate);
 if(!start || !end || start.giorno>=end.giorno) return [];
 const desc=$('.evento_descrizione').first().text().replace(/\s+/gu,' ').trim();
 const mesi=['gennaio','febbraio','marzo','aprile','maggio','giugno','luglio','agosto','settembre','ottobre','novembre','dicembre'];
 const result=new Map();
 function add(day,month,year,ora){
  const giorno=giornoValido(String(year),String(month).padStart(2,'0'),String(day).padStart(2,'0'));
  if(giorno && giorno>=start.giorno && giorno<=end.giorno && ora) result.set(giorno+'T'+ora,{giorno,ora});
 }
 // Explicit theatre schedule headed Quando, terminated by Dove.
 const quando=desc.match(/\bQuando:\s*([^]*?)\bDove:/iu)?.[1];
 const ora=oraRiepilogo($);
 if(quando && ora && categoriaScheda($,evento)==='teatro') {
  const dates=[...quando.matchAll(/\b(\d{1,2})\s+(\p{L}+)\s+(\d{4})\b/gu)];
  if(dates.length>=2) for(const m of dates) add(m[1],mesi.indexOf(m[2].toLowerCase())+1,m[3],ora);
 }
 // Explicit cinema projection dates and times, not opening hours.
 if(categoriaScheda($,evento)==='cinema' && start.giorno.slice(0,4)===end.giorno.slice(0,4)) {
  const m=desc.match(/\bProiezioni:\s*(\d{1,2}(?:\s*(?:,|e)\s*\d{1,2})*)\s+(\p{L}+)\s+alle\s+((?:[01]?\d|2[0-3])[:.][0-5]\d(?:\s*(?:,|e)\s*(?:alle\s+)?(?:[01]?\d|2[0-3])[:.][0-5]\d)*)\s*\./iu);
  if(m) for(const day of m[1].match(/\d+/g)) for(const time of m[3].match(/\d{1,2}[:.]\d{2}/g)) add(day,mesi.indexOf(m[2].toLowerCase())+1,start.giorno.slice(0,4),time.replace('.',':').padStart(5,'0'));
 }
 return [...result.values()];
}

export async function anteprimaTaccoDiBacco({limite=25, offset=0, adesso=new Date(), fetchFonte=fetch}={}) {
    if (!Number.isInteger(limite) || limite<1 || limite>100) throw new Error('LIMITE_TACCO_DI_BACCO_NON_VALIDO');

   if (!Number.isSafeInteger(offset) || offset<0) throw new Error('OFFSET_TACCO_DI_BACCO_NON_VALIDO');const oggi = giornoItaliano(adesso);
    const agenda = load(await leggiFonte(AGENDA, fetchFonte));
    const datiAgenda = datiAgendaTacco(agenda);
    const schede = new Map();
    for (const link of agenda('a[href]').toArray()) {
        const href = agenda(link).attr('href');
        if (!URL.canParse(href, AGENDA)) continue;
        const url = new URL(href, AGENDA);
        const id = url.pathname.match(/^\/puglia\/eventi\/(\d+)\.html$/)?.[1];
        if (url.origin===new URL(AGENDA).origin && id) schede.set(id, url.origin+url.pathname);
    }
    if (!schede.size) throw new Error('AGENDA_TACCO_DI_BACCO_SENZA_SCHEDE');
    const elencoSchede = [...schede];
   const offsetEffettivo = offset % elencoSchede.length;
   const batch = elencoSchede.slice(offsetEffettivo, offsetEffettivo + limite);
   const prossimoOffset = offsetEffettivo + batch.length >= elencoSchede.length ? 0 : offsetEffettivo + batch.length;
   const statistiche = {schede_rilevate:schede.size, schede_agenda:datiAgenda.size, schede_lette:0, schede_non_leggibili:0, senza_data_singola:0};
    const candidati = [];
    const schedeDaVerificare = [];
    for (const [id,url] of batch) {
        try {
            const base = datiAgenda.get(id) ?? {};
            const $ = load(await leggiFonte(url, fetchFonte));
            const eventi = $('script[type="application/ld+json"]').toArray().flatMap(script=>{
                try { return eventiStrutturati(JSON.parse($(script).text())); }
                catch { return []; }
            });
            const evento = eventi.length===1 ? eventi[0] : null;
            if (evento?.eventStatus?.endsWith?.('EventCancelled')) {
                statistiche.schede_lette++;
                continue;
            }
            const data = pianificazione(evento?.startDate);
            const fine = pianificazione(evento?.endDate);
            let sessione = data && (!evento.endDate || fine?.giorno===data.giorno) ? data : null;
            if (!evento?.startDate && !eventi.length &&
                $('a[href]').toArray().some(a=>$(a).attr('href').includes('az=ics'))) {
                const ics = new URL('/index.php', AGENDA);
                ics.search = new URLSearchParams({az:'ics',id_evento:id,md:'evt',reg:'puglia'});
                sessione = calendarioSingolo(await leggiFonte(ics,fetchFonte));
            }
            statistiche.schede_lette++;
            const titolo = (typeof evento?.name==='string' ? testoScheda(evento.name) : $('h1').first().text().trim()) || base.titolo;
            if (!sessione && !eventi.length && base.giorno) sessione = {giorno:base.giorno,ora:null};
            const sessioni = sessione ? [sessione] : sessioniEspliciteTacco($,evento);
            if (!sessioni.length) {
                statistiche.senza_data_singola++;
                if (titolo) schedeDaVerificare.push({ref:'evento:'+id, titolo, url, comune:base.comune??null, sede:base.sede??null, periodo:base.periodo??null, immagine:base.immagine??null, motivo:'SESSIONI_NON_DETERMINATE'});
                continue;
            }
            for (const sessione of sessioni) {
            if (!titolo || sessione.giorno<oggi) continue;
            const indirizzo = evento?.location?.address;
            const comune = (typeof indirizzo?.addressLocality==='string' ? indirizzo.addressLocality.trim() : null) || base.comune || null;
            const sede = (typeof evento?.location?.name==='string' ? evento.location.name.trim() : null) || base.sede || null;
            const ora = sessione.ora ?? oraRiepilogo($);
            const dati = daVerificare({comune, sede, ora});
            candidati.push({
                ref:'evento:'+id+':'+sessione.giorno+(ora?':'+ora:''), titolo, url, ...sessione, ora, comune, sede, categoria:categoriaScheda($,evento)==='altro' ? (base.categoria !== 'altro' && base.categoria ? base.categoria : /\b(?:concerto|concerti|recital)\b/iu.test(titolo) ? 'musica' : 'altro') : categoriaScheda($,evento), immagine:base.immagine ?? null,
                esito:dati.length ? 'DA_VERIFICARE' : 'CANDIDATO',
                dati_da_verificare:dati
            });
            }
        } catch {
            statistiche.schede_non_leggibili++;
        }
    }
    if (!statistiche.schede_lette) throw new Error('SCHEDE_TACCO_DI_BACCO_NON_LEGGIBILI');
    return riepilogaAnteprima(SORGENTE,candidati,Math.max(limite,Math.min(1000,candidati.length)),{...statistiche, offset:offsetEffettivo, prossimo_offset:prossimoOffset, batch_size:batch.length, batch_completato:prossimoOffset===0 && statistiche.schede_non_leggibili===0, schede_da_verificare:schedeDaVerificare});
}
