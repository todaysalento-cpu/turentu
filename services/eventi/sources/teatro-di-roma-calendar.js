import {giornoValido} from './event-preview.js';

export const teatroRomaCalendario = 'https://www.teatrodiroma.net/calendario/';
export const teatroRomaHost = hostname => /^(?:www\.)?teatrodiroma\.net$/iu.test(hostname);

const mesi = ['gennaio','febbraio','marzo','aprile','maggio','giugno',
    'luglio','agosto','settembre','ottobre','novembre','dicembre'];
const mese = '(?:'+mesi.map(nome=>nome+'|'+nome.slice(0,3)+'\\.?').join('|')+')';
const intervallo = new RegExp(
    '^(\\d{1,2})(?:\\s+('+mese+'))?(?:\\s+(20\\d{2}))?\\s*[-–—]\\s*(\\d{1,2})\\s+('+mese+')\\s+(20\\d{2})$', 'iu'
);
const dataSingola = new RegExp('^(\\d{1,2})\\s+('+mese+')\\s+(20\\d{2})$', 'iu');
const sale = /\bTeatro (?:Argentina|Valle|India|Torlonia)\b/iu;

const pulisci = testo => testo.replace(/\s+/gu,' ').trim();
const numeroMese = parola => mesi.findIndex(m=>m.slice(0,3)===parola.toLowerCase().slice(0,3))+1;

function dateCartellone(testo) {
    const range = testo.match(intervallo);
    if (range) {
        const [,primo,mesePrimo,annoPrimo,ultimo,meseUltimo,annoUltimo] = range;
        const primoMese = numeroMese(mesePrimo ?? meseUltimo);
        const ultimoMese = numeroMese(meseUltimo);
        const primoAnno = annoPrimo ?? Number(annoUltimo)-Number(primoMese>ultimoMese);
        const data = giornoValido(primoAnno,primoMese,primo);
        const dataFine = giornoValido(annoUltimo,ultimoMese,ultimo);
        return data && dataFine && data <= dataFine ? {data,dataFine} : null;
    }
    const singola = testo.match(dataSingola);
    const data = singola && giornoValido(singola[3],numeroMese(singola[2]),singola[1]);
    return data ? {data,dataFine:data} : null;
}

function spettacolo(href, base) {
    if (!href || !URL.canParse(href,base)) return null;
    const url = new URL(href,base);
    if (url.protocol!=='https:' || !teatroRomaHost(url.hostname) || url.username || url.password || url.port ||
        !/^\/spettacoli\/(?:[^/]+\/){2}[^/]+\/?$/u.test(url.pathname)) return null;
    url.search='';
    url.hash='';
    return url;
}

export function leggiCartelloneTeatroRoma($, page, cover) {
    const eventi = new Map();
    for (const link of $('a[href]').toArray()) {
        const anchor = $(link);
        const url = spettacolo(anchor.attr('href'), page);
        const titolo = pulisci(anchor.text());
        if (!url || !titolo || /^(?:scopri|acquista|leggi|info|biglietti)/iu.test(titolo) ||
            eventi.has(url.pathname)) continue;
        for (const parent of anchor.parents().toArray().slice(0,6)) {
            const card = $(parent);
            const altriSpettacoli = card.find('a[href]').toArray().some(element => {
                const altro = spettacolo($(element).attr('href'),page);
                return altro && altro.pathname!==url.pathname;
            });
            if (altriSpettacoli) break;
            const date = card.find('*').toArray().flatMap(element => {
                const periodo = dateCartellone(pulisci($(element).text()));
                return periodo ? [periodo] : [];
            });
            const periodo = date[0];
            if (!periodo) continue;
            const sede = card.find('*').toArray().filter(element => !$(element).children().length)
                .map(element => pulisci($(element).text()).match(sale)?.[0]).find(Boolean) ?? '';
            const img = card.find('img').first();
            eventi.set(url.pathname,{
                titolo:titolo.slice(0,180),...periodo,comune:'Roma',sede,url:url.href,
                immagine:cover(img.attr('data-src') ?? img.attr('src'),page),strutturato:false,tema:'teatro'
            });
            break;
        }
    }
    return [...eventi.values()];
}
