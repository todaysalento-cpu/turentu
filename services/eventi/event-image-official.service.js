import {load} from 'cheerio';

const testo = v => String(v ?? '').normalize('NFD').replace(/\p{M}/gu,'')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const dataItaliana = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Rome'});
const mesi = 'gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre'.split(' ');
const PORTALE = 'visitmassafra.it';
const ASSET = 'api.visitmassafra.it';
const PATH_ASSET = '/storage/v1/object/public/media/';
const COMUNE_MONOPOLI = 'www.comune.monopoli.ba.it';

function urlPubblico(value,base) {
    if(typeof value!=='string'||!value||!URL.canParse(value,base)) return null;
    const url=new URL(value,base);
    return url.protocol==='https:'&&!url.username&&!url.password&&!url.port?url:null;
}

export function linkFontiUfficiali(html,pagina) {
    if(!['andiamoinpuglia.it','www.andiamoinpuglia.it'].includes(pagina.hostname)) return [];
    const $=load(html);
    const titoli=$('h2,h3,h4').filter((_,h)=>testo($(h).text())==='fonte ufficiale');
    const link=new Map();
    for(const titolo of titoli.toArray()){
        const elementi=$(titolo).nextUntil('h1,h2,h3,h4');
        for(const a of elementi.find('a[href]').add(elementi.filter('a[href]')).toArray()){
            const url=urlPubblico($(a).attr('href'),pagina.href);
            if(!url||url.hostname===pagina.hostname||url.pathname==='/'||url.pathname==='/index.php') continue;
            url.hash='';
            link.set(url.href,{url:url.href,title:$(a).text().trim()||url.hostname,ufficiale:true});
        }
    }
    return [...link.values()].slice(0,4);
}

export function hostCopertinaAutorizzato(immagine,pagina,sorgente) {
    const url=urlPubblico(immagine);
    const scheda=urlPubblico(pagina);
    if(!url) return null;
    if(url.hostname===sorgente) return url.hostname;
    if(sorgente==='www.foggiareporter.it'&&scheda?.hostname===sorgente&&
        url.hostname==='cdn26.webmaster360.it'&&!url.search&&
        /^\/\d{4}\/(?:0[1-9]|1[0-2])\/covers\/[a-z\d_-]+\.(?:webp|jpe?g|png)$/iu.test(url.pathname)) return url.hostname;
    if(scheda?.hostname===sorgente&&/^i[0-3]\.wp\.com$/u.test(url.hostname)&&
        url.pathname.startsWith('/'+sorgente+'/wp-content/uploads/')&&
        /^\/[a-z0-9.-]+\/wp-content\/uploads\/(?:[a-z0-9_-]+\/)*[a-z0-9_.%-]+\.(?:webp|jpe?g|png)$/iu.test(url.pathname)&&
        !/%(?:2f|5c|2e)/iu.test(url.pathname)) return url.hostname;
    if(sorgente===PORTALE&&scheda?.hostname===PORTALE&&scheda.pathname.startsWith('/it/eventi/')&&
        url.hostname===ASSET&&url.pathname.startsWith(PATH_ASSET)&&
        !url.search&&/\.(?:webp|jpe?g|png)$/i.test(url.pathname)) return url.hostname;
    return null;
}

function locandinaMassafra(raw,pagina) {
    let url=urlPubblico(raw,pagina.href);
    if(url?.hostname===PORTALE&&url.pathname==='/_next/image'){
        url=urlPubblico(url.searchParams.get('url'));
    }
    return url?.hostname===ASSET&&hostCopertinaAutorizzato(url.href,pagina.href,PORTALE)?url.href:null;
}

export function immaginiFontiUfficiali(html,pagina,event,ufficiale=false) {
    const $=load(html);
    $('script,style,nav,footer').remove();
    const titolo=testo(event.titolo);
    const giorno=dataItaliana.format(new Date(event.data_inizio));
    const [anno,mese,data]=giorno.split('-');
    const dataTesto=new RegExp('\\b0?'+Number(data)+'\\s*(?:de\\s+)?'+mesi[Number(mese)-1]+'\\b','iu');
    const corpo=testo($('main').length?$('main').text():$('body').text());
    const immagini=new Map();
    if(pagina.hostname===PORTALE&&pagina.pathname.startsWith('/it/eventi/')&&
        testo(event.citta)==='massafra'&&testo($('h1').first().text())===titolo){
        for(const nodo of $('img[alt]').toArray()){
            const originale=$(nodo).attr('alt')??'';
            const alt=testo(originale);
            const elenco=originale.match(/date\s+di\s+([\p{L}]+)\s*\(((?:\s*\d{1,2}\s*(?:,|e)?)+)\)/iu);
            const dataElencata=elenco&&testo(elenco[1])===mesi[Number(mese)-1]&&
                elenco[2].match(/\d+/g).some(numero=>Number(numero)===Number(data));
            if(!alt.includes('locandina')||!alt.includes(titolo.replace(/^(?:il|lo|la|l) /u,''))||!(dataTesto.test(alt)||dataElencata)||
                !(pagina.pathname.includes(anno)||corpo.includes(anno))) continue;
            const url=locandinaMassafra($(nodo).attr('src'),pagina);
            if(url) immagini.set(url,{confidenza:96,tipo:null});
        }
    }
    const titoloScheda=testo($('h1').first().text().split('\u00b7')[0]);
    if(['www.taranto2mari.it','taranto2mari.it'].includes(pagina.hostname)&&
        /^\/(?:it\/|en\/)?eventi\/[^/]+\/?$/u.test(pagina.pathname)&&
        testo(event.citta)==='taranto'&&titolo&&titoloScheda===titolo&&
        pagina.pathname.replace(/\/$/u,'').endsWith('-'+giorno)&&
        new RegExp(dataTesto.source+' '+anno+'\\b','iu').test(corpo)&&/\btaranto\b/u.test(corpo)){
        for(const nodo of $('img[alt][src]').toArray()){
            const alt=testo($(nodo).attr('alt'));
            if(alt!==titolo&&!alt.startsWith(titolo+' ')) continue;
            const url=urlPubblico($(nodo).attr('src'),pagina.href);
            if(url?.hostname===pagina.hostname&&/^\/uploads\/event-ingest\/[^/]+\.(?:webp|jpe?g|png)$/iu.test(url.pathname)){
                immagini.set(url.href,{confidenza:95,tipo:null});
            }
        }
    }
    if(ufficiale&&pagina.hostname===COMUNE_MONOPOLI&&pagina.pathname.startsWith('/Vivere-il-Comune/Eventi/')&&
        testo(event.citta)==='monopoli'&&dataTesto.test(corpo)&&corpo.includes(anno)){
        const parole=titolo.split(' ').filter(parola=>parola.length>3);
        if(parole.length>=2&&parole.every(parola=>corpo.includes(parola))){
            for(const nodo of $('a[href]').toArray()){
                const url=urlPubblico($(nodo).attr('href'),pagina.href);
                if(url?.hostname===COMUNE_MONOPOLI&&/^\/content\/download\/\d+\/\d+\/file\/[^/]+\.(?:jpe?g|webp|png)$/i.test(url.pathname)&&
                    testo($(nodo).text()).includes('apulia antiqua')){
                    immagini.set(url.href,{confidenza:55,tipo:'MANIFESTO_RASSEGNA'});
                }
            }
        }
    }
    return immagini;
}
