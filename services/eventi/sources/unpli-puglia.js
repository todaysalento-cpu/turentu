import {load} from 'cheerio';

const URL_ARTICOLI = 'https://www.prolocopuglia.it/wp-json/wp/v2/posts';
const MESI = 'gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre'.split(' ');
const OGGI_ITALIA = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Rome'});
const GIORNI_SETTIMANA = 'lunedì|martedì|mercoledì|giovedì|venerdì|sabato|domenica';
const GIORNO = `(?:(?:${GIORNI_SETTIMANA})\\s+)?[0-9]{1,2}`;
const DATE_ESPLICITE = new RegExp(
    `(?<![\\p{L}\\d])(${GIORNO}(?:\\s*(?:,|\\be\\b)\\s*${GIORNO})*)\\s+(${MESI.join('|')})\\s+(20[0-9]{2})\\b`,
    'giu'
);

function testo(html) {
    const $ = load(html ?? '');
    $('script, style').remove();
    $('br, p, li, h1, h2, h3, h4').after('\n');
    return $.text().replace(/\r/g,'').replace(/[ \t\u00a0]+/g,' ').trim();
}

function dataValida(anno, mese, giorno) {
    const iso = `${anno}-${String(mese).padStart(2,'0')}-${String(giorno).padStart(2,'0')}`;
    const data = new Date(iso);
    return Number.isFinite(data.getTime()) && data.toISOString().startsWith(iso) ? iso : null;
}

export function preparaAnteprimaUnpli(articoli, {adesso=new Date()} = {}) {
    const oggi = OGGI_ITALIA.format(adesso);
    const candidati = new Map();
    const conteggi = {articoli:articoli.length, con_date_future:0, con_solo_date_passate:0, senza_date_esplicite:0};
    for (const articolo of articoli) {
        const titolo = testo(articolo.title?.rendered);
        const localita = titolo.match(/^([^:]+?)\s*\((BA|BT|BR|FG|LE|TA|BAT)\)\s*:/u);
        const giorni = new Set();
        for (const riga of [titolo, ...testo(articolo.content?.rendered).split('\n')]) {
            for (const gruppo of riga.matchAll(DATE_ESPLICITE)) {
                // La fine di un intervallo non è, da sola, un appuntamento.
                const prima = riga.slice(0,gruppo.index).trimEnd();
                if (/\b(?:al|fino al|dal|dalla)$/iu.test(prima)) continue;
                const mese = MESI.indexOf(gruppo[2].toLowerCase())+1;
                for (const [giorno] of gruppo[1].matchAll(/[0-9]{1,2}/g)) {
                    const data = dataValida(gruppo[3],mese,giorno);
                    if (data) giorni.add(data);
                }
            }
        }
        const future = [...giorni].filter(data=>data>=oggi);
        if (future.length) conteggi.con_date_future++;
        else if (giorni.size) conteggi.con_solo_date_passate++;
        else conteggi.senza_date_esplicite++;
        for (const giorno of future) {
            const ref = `articolo:${articolo.id}:${giorno}`;
            candidati.set(ref,{
                ref, articolo_id:articolo.id, titolo_articolo:titolo, url:articolo.link,
                pubblicato_il:articolo.date, giorno, comune:localita?.[1]??null,
                provincia:localita?.[2]==='BAT'?'BT':localita?.[2]??null,
                ora:null, sede:null, esito:'DA_VERIFICARE',
                dati_da_verificare:localita?['orario','sede']:['comune','orario','sede']
            });
        }
    }
    return {
        sorgente:'unpli-puglia', mode:'--dry-run', ...conteggi,
        candidati:[...candidati.values()].sort((a,b)=>a.giorno.localeCompare(b.giorno)||a.articolo_id-b.articolo_id)
    };
}

export async function anteprimaUnpliPuglia({limite=25, fetchArticoli=fetch} = {}) {
    if (!Number.isInteger(limite) || limite<1 || limite>100) throw new Error('LIMITE_UNPLI_NON_VALIDO');
    const url = new URL(URL_ARTICOLI);
    url.search = new URLSearchParams({per_page:String(limite),orderby:'date',order:'desc',
        _fields:'id,date,link,title,content'}).toString();
    const risposta = await fetchArticoli(url,{headers:{accept:'application/json'},signal:AbortSignal.timeout(15000)});
    if (!risposta.ok) throw new Error(`UNPLI_HTTP_${risposta.status}`);
    const articoli = await risposta.json();
    if (!Array.isArray(articoli) || articoli.some(a=>!Number.isSafeInteger(a?.id)||a.id<1||typeof a.link!=='string')) {
        throw new Error('RISPOSTA_UNPLI_NON_VALIDA');
    }
    return preparaAnteprimaUnpli(articoli);
}
