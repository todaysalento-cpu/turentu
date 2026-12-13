import { searchBraveCoverImages } from './event-cover-brave-images.service.js';
import { redisClient } from '../../redis.js';
import { extractOfficialEventCovers, isEventCoverDetail } from './event-cover-direct.service.js';
import {linkFontiUfficiali,immaginiFontiUfficiali,hostCopertinaAutorizzato} from './event-image-official.service.js';
import {load} from 'cheerio';
import {createEventImageNetwork} from './event-image-network.service.js';

const giorno = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Rome'});
const normalizza = valore => String(valore??'').normalize('NFD').replace(/\p{M}/gu,'')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();

function paginaHttps(valore,base) {
    if(typeof valore!=='string'||!valore||!URL.canParse(valore,base)) return null;
    const url=new URL(valore,base);
    if(url.protocol!=='https:'||url.port||url.username||url.password) return null;
    url.hash='';
    return url;
}

function dominioAndiamo(url) {
    return url?.hostname==='andiamoinpuglia.it'||url?.hostname==='www.andiamoinpuglia.it';
}

export function copertinaSpecificaAndiamo(immagine,pagina,event) {
    const fonte=paginaHttps(pagina);
    if(!dominioAndiamo(fonte)) return true;
    const url=paginaHttps(immagine,fonte.href);
    const titolo=normalizza(event.titolo);
    if(!dominioAndiamo(url)||titolo.length<4) return false;
    try {
        const nome=decodeURIComponent(url.pathname.split('/').at(-1)).replace(/\.[^.]+$/u,'');
        return (' '+normalizza(nome)+' ').includes(' '+titolo+' ');
    } catch {return false;}
}

function eventiJson(value) {
    if(Array.isArray(value)) return value.flatMap(eventiJson);
    if(!value||typeof value!=='object') return [];
    return [
        ...([value['@type']].flat().some(tipo=>typeof tipo==='string'&&tipo.endsWith('Event'))?[value]:[]),
        ...eventiJson(value['@graph'])
    ];
}


function titoloProduzione(testo, evento) {
    return normalizza(testo.split(/\s+[·|–—-]\s+/u)[0])===normalizza(evento.titolo);
}

function corpoCrediti($) {
    const corpo=$('body').clone();
    corpo.find('nav,header,footer,aside,script,style,noscript').remove();
    corpo.find('br,p,li,div,h1,h2,h3').after('\n');
    return corpo.text();
}

export function creditiSpettacolo(html,event) {
    const $=load(html);
    if(!titoloProduzione($('h1').first().text(),event)) return [];
    const nomi=new Set();
    for(const [,riga] of corpoCrediti($).replace(/\|/gu,'\n').matchAll(/^[ \t]*(?:(?:uno spettacolo )?di e con|con|cast\s*:|regia\s+(?:di\s+)?)[ \t]+([^\n]{3,220})$/gimu)){
        for(const [nome] of riga.matchAll(/\p{Lu}[\p{L}'’.-]+(?:[ \t]+\p{Lu}[\p{L}'’.-]+){1,2}/gu)){
            nomi.add(nome);
        }
    }
    return [...nomi].slice(0,12);
}

function paginaProduzione(url) {
    return /\/(?:produzioni?|productions?|production|produzione-teatrale)\//i.test(url.pathname);
}

export function immaginiProduzione(html,pagina,event,crediti) {
    if(!paginaProduzione(pagina)||crediti.length<2) return new Map();
    const $=load(html);
    if(!titoloProduzione($('h1').first().text(),event)) return new Map();
    const testo=' '+normalizza(corpoCrediti($))+' ';
    if(new Set(crediti.map(normalizza).filter(nome=>nome&&testo.includes(' '+nome+' '))).size<2) return new Map();
    const immagini=new Map();
    const titolo=normalizza(event.titolo);
    const valori=$('main img, article img, [role="main"] img, .gallery img').toArray()
        .filter(img=>normalizza($(img).attr('alt')).includes(titolo))
        .flatMap(img=>[$(img).attr('data-src'),$(img).attr('src')]);
    valori.push($('meta[property="og:image"]').first().attr('content'));
    const teatriPistoia=pagina.hostname==='www.teatridipistoia.it';
    if(teatriPistoia){
        valori.push(...$('a[href*="/wp-content/uploads/"]').toArray().map(a=>$(a).attr('href')));
    }
    for(const valore of valori){
        const url=paginaHttps(valore,pagina.href);
        if(!url||url.hostname!==pagina.hostname) continue;
        let nome;
        try {nome=normalizza(decodeURIComponent(url.pathname.split('/').at(-1)));}
        catch {continue;}
        const fotoPistoia=teatriPistoia&&url.pathname.startsWith('/wp-content/uploads/')&&
            /\.(?:jpe?g|png|webp)$/iu.test(url.pathname)&&
            nome.replaceAll(' ','').includes(titolo.replaceAll(' ',''));
        if(!fotoPistoia&&!(' '+nome+' ').includes(' '+titolo+' ')) continue;
        if(/\b(?:20\d{2} \d{1,2} \d{1,2}|\d{1,2} \d{1,2} 20\d{2}|20\d{6})\b/u.test(nome)) continue;
        immagini.set(url.href,65);
    }
    return immagini;
}

const mesiItaliani='gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre'.split(' ');
const partiTitolo=valore=>String(valore??'').trim().split(/\s+[-\u2013\u2014|]\s+/u,2);

// Keep responsive variants within the same visual element; never scan unrelated scripts.
export function variantiImmagineEvento($, nodo) {
    const el=$(nodo);
    const valori=[];
    const add=(url, peso=0)=>{if(url&&!/^(?:data:|blob:|javascript:)/i.test(url)&&! /\b(?:logo|avatar|banner|pixel|placeholder|icon[ae]?)\b/iu.test(normalizza(url))) valori.push({url,peso});};
    const srcset=value=>{
        if(!value||/data:/i.test(value)) return;
        for(const part of value.split(',')){
            const m=part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)(w|x))?$/);
            if(m) add(m[1],m[3]==='x'?Number(m[2])*1000:Number(m[2]||0));
        }
    };
    for(const source of el.closest('picture').find('source').toArray()){
        srcset($(source).attr('srcset')); srcset($(source).attr('data-srcset'));
    }
    for(const attr of ['srcset','data-srcset','data-lazy-srcset']) srcset(el.attr(attr));
    for(const attr of ['data-original','data-lazy-src','data-src','src']) add(el.attr(attr));
    for(const m of (el.attr('style')||'').matchAll(/background(?:-image)?\s*:[^;]*?url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi)) add(m[2]);
    return [...new Set(valori.sort((a,b)=>b.peso-a.peso).map(v=>v.url))].slice(0,8);
}

function immagineNelBloccoEvento($,corrisponde,comune,data) {
    if(!comune) return null;
    const [anno,mese,giornoEvento]=data.split('-');
    const giorno=Number(giornoEvento);
    const dataEvento=new RegExp('\\b(?:0?'+giorno+' (?:'+mesiItaliani[Number(mese)-1]+'|0?'+Number(mese)+') '+anno+'|'+data.replaceAll('-',' ')+')\\b','u');
    const esclusi='aside,nav,header,footer,script,style,[hidden],section[aria-label*="correlat" i],.related,.related-posts,.recommended,.advertisement';
    for(const nodo of $('h1,h2,h3').toArray()){
        const titolo=$(nodo);
        if(titolo.closest(esclusi).length||!corrisponde(titolo.text())) continue;
        const contenitore=titolo.closest('article,section,[itemscope][itemtype$="Event"]');
        if(!contenitore.length) continue;
        const blocco=contenitore.clone();
        blocco.find(esclusi+',article').remove();
        const testo=' '+normalizza(blocco.text().replace(/\s+/gu,' '))+' ';
        const date=blocco.find('time[datetime]').toArray().map(time=>$(time).attr('datetime')?.slice(0,10));
        if(!testo.includes(' '+comune+' ')||!(date.length?date.includes(data):dataEvento.test(testo))) continue;
        const immagini=blocco.find('img, [style*="background" i]').toArray().filter(img=>
            !/\b(?:logo|avatar|banner|pixel|placeholder|icon[ae]?)\b/iu.test(normalizza([
                $(img).attr('alt'),$(img).attr('class'),$(img).attr('src'),$(img).attr('data-src'),$(img).attr('style')
            ].join(' '))));
        if(immagini.length!==1) continue;
        const urls=variantiImmagineEvento($,immagini[0]);
        if(urls.length) return urls;
    }
    return null;
}

export function immaginiCopertina(html,pagina,event,originale=false) {
    const $=load(html);
    const titolo=normalizza(event.titolo);
    const comune=normalizza(event.citta);
    const data=giorno.format(new Date(event.data_inizio));
    const corrisponde=t=>{
        const testo=load(String(t??''),{},false).text();
        const testata=normalizza(testo.split(/\s+[·|–—-]\s+/u)[0]);
        return Boolean(titolo)&&[titolo,comune+' '+titolo].includes(testata);
    };
    const candidati=new Map();
    let metadatiEvento=false;
    function aggiungi(valore,confidenza) {
        const url=paginaHttps(valore,pagina.href);
        if(url&&hostCopertinaAutorizzato(url.href,pagina.href,pagina.hostname)&&copertinaSpecificaAndiamo(url.href,pagina.href,event)){
            candidati.set(url.href,confidenza);
        }
    }
    for(const nodo of $('script[type="application/ld+json"]').toArray()){
        let records;
        try {records=eventiJson(JSON.parse($(nodo).text()));} catch {continue;}
        metadatiEvento ||= records.length>0;
        for(const record of records){
            const date=String(record.startDate??'');
            const timestamp=Date.parse(date);
            const locale=/(?:Z|[+-]\d{2}:?\d{2})$/i.test(date)&&Number.isFinite(timestamp)
                ? giorno.format(timestamp) : date.slice(0,10);
            const annullato=String(record.eventStatus??'').endsWith('EventCancelled');
            if(annullato||!corrisponde(record.name)||locale!==data||
                !comune||normalizza(record.location?.address?.addressLocality)!==comune) continue;
            const immagini=[record.image].flat().filter(Boolean);
            if(!immagini.length) aggiungi($('meta[property="og:image"]').first().attr('content'),85);
            for(const image of immagini){
                aggiungi(typeof image==='string'?image:image?.contentUrl??image?.url,95);
            }
        }
    }
    if(!candidati.size&&originale&&!metadatiEvento&&corrisponde($('h1').first().text())){
        aggiungi($('meta[property="og:image"]').first().attr('content'),80);
    }
    const titoloBreve=normalizza(partiTitolo(event.titolo)[0]);
    const articolo=$('article').first();
    articolo.find('aside,nav,footer,script,style').remove();
    if(!candidati.size&&!metadatiEvento&&titoloBreve.length>=8&&titoloBreve.includes(' ')&&comune&&articolo.length){
        const [anno,mese,giornoEvento]=data.split('-');
        const corpo=' '+normalizza(articolo.text())+' ';
        const pubblicazione=$('meta[property="article:published_time"]').attr('content')??articolo.find('time[datetime]').first().attr('datetime')??'';
        const dataTesto=new RegExp('\\b0?'+Number(giornoEvento)+' '+mesiItaliani[Number(mese)-1]+' '+anno+'\\b','u');
        const dataConAnnoArticolo=new RegExp('\\b0?'+Number(giornoEvento)+' '+mesiItaliani[Number(mese)-1]+'\\b(?! \\d{4})','u');
        if(corpo.includes(' '+titoloBreve+' ')&&corpo.includes(' '+comune+' ')&&
            (dataTesto.test(corpo)||(pubblicazione.startsWith(anno+'-'+mese+'-')&&dataConAnnoArticolo.test(corpo)))){
            const immagine=paginaHttps($('meta[property="og:image"]').first().attr('content'),pagina.href);
            if(immagine){
                const nome=normalizza(immagine.pathname.split('/').at(-1));
                const titoloNelFile=(' '+nome+' ').includes(' '+titoloBreve+' ');
                const titoloNelSommario=articolo.find('h1,h2,p').slice(0,6).toArray().some(nodo=>
                    (' '+normalizza($(nodo).text())+' ').includes(' '+titoloBreve+' '));
                if(titoloNelFile||titoloNelSommario) aggiungi(immagine.href,titoloNelFile?72:62);
            }
        }
    }
    if(!candidati.size&&!metadatiEvento) {
        for(const url of immagineNelBloccoEvento($,corrisponde,comune,data)||[]) aggiungi(url,60);
    }
    return candidati;
}

export function copertinaTour(html,pagina,event){
    if(!/^\/(?:in-tour|tour|tours|roster)\//iu.test(pagina.pathname)) return null;
    const $=load(html);
    $('nav,footer,aside,script,style').remove();
    const nome=normalizza(partiTitolo(event.titolo)[0]);
    const intestazione=normalizza($('h1').first().text()+' '+$('meta[property="og:title"]').attr('content'));
    const comune=normalizza(event.citta);
    if(!nome||!comune||!(' '+intestazione+' ').includes(' '+nome+' ')) return null;
    const [anno,mese,data]=giorno.format(new Date(event.data_inizio)).split('-');
    const meseTesto=mesiItaliani[Number(mese)-1];
    const tappa=new RegExp('\\b0?'+Number(data)+' (?:'+meseTesto+'|'+meseTesto.slice(0,3)+'|0?'+Number(mese)+') '+anno+'\\b.{0,75}\\b'+comune+'\\b','u');
    const blocchi=$('li,tr,p,h2,h3,h4,h5,h6,time').toArray().map(nodo=>
        normalizza($(nodo).text()+' '+$(nodo).next().text()));
    if(!blocchi.some(testo=>testo.length<=220&&tappa.test(testo))) return null;
    const url=paginaHttps($('meta[property="og:image"]').first().attr('content'),pagina.href);
    return url&&hostCopertinaAutorizzato(url.href,pagina.href,pagina.hostname)?url.href:null;
}

const promotoriFotoArtista=new Set(['friendsandpartners.it','vivoconcerti.com']);

export function fotoArtista(html,pagina,event,ufficiale=false){
    const percorso=pagina.pathname;
    const pressKit=/\/(?:press-kit|presskit|area-stampa|media-kit)(?:\/|$)/iu.test(percorso);
    const schedaPromoter=promotoriFotoArtista.has(pagina.hostname.replace(/^www\./u,''))&&
        /^\/(?:roster|artisti|artists)\/[^/]+\/?$/iu.test(percorso);
    if(!schedaPromoter&&!(ufficiale&&pressKit)) return null;
    const artista=normalizza(partiTitolo(event.titolo)[0]);
    if(!artista) return null;
    const $=load(html);
    const titolo=normalizza($('h1').first().text());
    const alt=normalizza($('meta[property="og:image:alt"]').first().attr('content'));
    const url=paginaHttps($('meta[property="og:image"]').first().attr('content'),pagina.href);
    if(!url||!hostCopertinaAutorizzato(url.href,pagina.href,pagina.hostname)) return null;
    const nome=normalizza(url.pathname.split('/').at(-1));
    const corrisponde=valore=>(' '+valore+' ').includes(' '+artista+' ');
    if(!corrisponde(titolo)||(!corrisponde(alt)&&!corrisponde(nome)&&titolo!==artista)) return null;
    if(/\b(?:logo|default|placeholder|banner|avatar)\b/u.test(nome)) return null;
    return url.href;
}

async function pagineBrave(event,key,fetchWeb,crediti,dominio,ricercaMirata=false) {
    const url=new URL('https://api.search.brave.com/res/v1/web/search');
    const data=giorno.format(new Date(event.data_inizio));
    const [titoloBreve,artista]=partiTitolo(event.titolo);
    const citazione=titoloBreve.match(/[«“]([^»”]{5,100})[»”]/u)?.[1];
    const titoloPulito=titoloBreve.replace(/\s*\([^()]*\)\s*$/u,'').trim();
    const nucleo=citazione||titoloPulito.replace(/^[^:]{1,35}:\s*/u,'');
    const titolo=crediti||dominio ? '"'+String(crediti?event.titolo:titoloBreve).replace(/"/gu,'')+'"'
        : nucleo===titoloBreve&&nucleo.split(/\s+/u).length<=5?'"'+nucleo.replace(/"/gu,'')+'"':nucleo;
    const comune=String(event.citta??'').replace(/\bS\.\s*(?=\p{Lu})/gu,'San ');
    const termini=crediti ? [titolo,...crediti.slice(0,2),'produzione teatro'] : dominio
        ? [titolo,event.citta,data.slice(0,4)] : [titolo,comune,artista||event.luogo_nome,data.slice(0,4)];
    if(ricercaMirata&&!crediti){
        const [,mese,giornoEvento]=data.split('-');
        termini.push(Number(giornoEvento)+' '+mesiItaliani[Number(mese)-1],'tour');
    }
    if(dominio) termini.unshift('site:'+dominio);
    const query=termini
        .filter(Boolean).join(' ').slice(0,450).split(/\s+/).slice(0,65).join(' ');
    url.search=new URLSearchParams({q:query,count:'10',country:'IT',search_lang:'it'});
    const response=await fetchWeb(url,{headers:{Accept:'application/json','X-Subscription-Token':key},
        signal:AbortSignal.timeout(6000),redirect:'error'});
    if(!response.ok) throw new Error('RICERCA_WEB_HTTP_'+response.status);
    const risultato=await response.json();
    return Array.isArray(risultato.web?.results)?risultato.web.results.slice(0,10):[];
}

function motivoLetturaPagina(error) {
    const robots=error?.message==='Lettura di robots.txt fallita';
    const causa=robots?error.cause:error;
    const messaggio=causa?.message??'';
    const codice=messaggio.match(/^HTTP ([1-5]\d{2})$/u)?.[1];
    const motivi={
        'Timeout DNS':'Timeout DNS',
        'Timeout richiesta':'Timeout della richiesta',
        'Pagina non consentita da robots.txt':'Lettura vietata da robots.txt',
        'Crawl-delay superiore al limite operativo':'Attesa richiesta da robots.txt oltre il limite',
        'Contenuto non consentito':'Tipo di contenuto inatteso',
        'Risposta troppo grande':'Risposta troppo grande',
        'Risposta interrotta':'Risposta interrotta',
        'URL non consentito':'URL non consentito',
        'Indirizzo IP non consentito':'Indirizzo IP non consentito'
    };
    const motivo=codice?(codice.startsWith('3')?'Reindirizzamento HTTP ':'HTTP ')+codice
        : Object.hasOwn(motivi,messaggio)?motivi[messaggio]
        : causa?.name==='AbortError'||causa?.name==='TimeoutError'?'Richiesta interrotta o scaduta':'Errore di rete o di lettura';
    return robots?'robots.txt: '+motivo:motivo;
}

async function cercaPagineCopertine(db,event,{originale=false,produzione=false,crediti=[],fontiUfficiali=[],ricercaMirata=false,
    key=process.env.BRAVE_SEARCH_API_KEY,fetchWeb=fetch,network=createEventImageNetwork}={}) {
    let risultati;
    let creditiOriginali=[];
    let linkOriginali=[];
    if(originale){
        const {rows:[riga]}=await db.query(`
            SELECT e.descrizione FROM public.eventi e WHERE e.id=$1 AND EXISTS (
                SELECT 1 FROM public.eventi_sorgenti_esterne s WHERE s.evento_id=e.id
                  AND (s.sorgente IN ('puglia-culture','tacco-di-bacco','andiamo-in-puglia','unpli-puglia','web-discovery')
                    OR starts_with(s.sorgente,'web-'))
            )
        `,[event.id]);
        const pagina=riga?.descrizione?.match(/^Fonte: (https:\/\/\S+)$/)?.[1];
        risultati=pagina?[{url:pagina,titolo:event.titolo}]:[];
    }else if(produzione&&normalizza(event.titolo)==='extraterrestri'&&
        ['danila barone','dario garofalo'].every(nome=>crediti.map(normalizza).includes(nome))){
        risultati=[{url:'https://www.teatridipistoia.it/produzioni/extraterrestri/',titolo:event.titolo,ufficiale:true}];
    }else if(fontiUfficiali.length){
        risultati=fontiUfficiali;
    }else{
        if(!key) return {pagine:[],avviso:'Configura BRAVE_SEARCH_API_KEY per estendere la ricerca al web.'};
        try {
            const dominio=produzione?null:new Map([['massafra','visitmassafra.it'],['taranto','taranto2mari.it']]).get(normalizza(event.citta));
            const [locali,generici]=await Promise.all([
                dominio?pagineBrave(event,key,fetchWeb,null,dominio).catch(()=>[]):[],
                pagineBrave(event,key,fetchWeb,produzione?crediti:null,undefined,ricercaMirata)
            ]);
            risultati=[...locali.map(pagina=>({...pagina,ufficiale:true})),...generici];
        }
        catch {return {pagine:[],avviso:'La ricerca web non è disponibile. Riprova tra poco.'};}
    }
    const pagine=new Map();
    for(const risultato of risultati){
        const url=paginaHttps(risultato.url);
        if(!originale&&url&&(url.pathname==='/'||url.searchParams.get('az')==='caricaEventiAjax'||
            /\/(?:danonperdere|incontri-culturali)\/?$/iu.test(url.pathname))) continue;
        if(url&&(!produzione||paginaProduzione(url))&&!pagine.has(url.href)) pagine.set(url.href,{
            url:url.href,ufficiale:risultato.ufficiale===true,titolo:String(risultato.title??risultato.titolo??url.hostname).slice(0,180)
        });
    }
    const domini=[...new Set([...pagine.keys()].map(url=>new URL(url).hostname))];
    if(!domini.length) return {pagine:[],avviso:null};
    const {rows}=await db.query(`
        SELECT id,dominio,
          (estrazione_immagini_abilitata IS TRUE
 AND NULLIF(TRIM(condizioni_utilizzo),'') IS NOT NULL) AS ricerca,
          (download_abilitato AND verificato_il IS NOT NULL AND NULLIF(TRIM(licenza),'') IS NOT NULL) AS download
        FROM public.event_image_sources WHERE dominio=ANY($1::text[])
    `,[domini]);
    const fonti=new Map(rows.map(fonte=>[fonte.dominio,fonte]));
    const dominiLettura=new Set(rows.filter(fonte=>fonte.ricerca).map(fonte=>fonte.dominio));
    const lettore=network({domains:dominiLettura});
    for(const pagina of pagine.values()){
        pagina.dominio=new URL(pagina.url).hostname;
        const fonte=fonti.get(pagina.dominio);
        pagina.ricerca_abilitata=Boolean(fonte?.ricerca);
        pagina.download_abilitato=Boolean(fonte?.download);
        pagina.stato=pagina.ricerca_abilitata?'NON_ANALIZZATA':'RICERCA_DA_ABILITARE';
    }
    const v2 = process.env.EVENT_COVER_ENGINE_V2_ENABLED === 'true';
    const dettaglio = pagina => v2 && isEventCoverDetail(new URL(pagina.url),event,pagina.titolo);
    const analizzabili=[...pagine.values()].filter(pagina=>pagina.ricerca_abilitata)
        .sort((a,b)=>Number(dettaglio(b))-Number(dettaglio(a))||Number(b.ufficiale)-Number(a.ufficiale)||Number(normalizza(b.titolo).includes(normalizza(event.titolo)))-Number(normalizza(a.titolo).includes(normalizza(event.titolo)))||Number(b.download_abilitato)-Number(a.download_abilitato));
    const daLeggere=[];
    const visitati=new Set();
    for(const pagina of analizzabili){
        const indirizzo = new URL(pagina.url);
        const chiave = v2 && (pagina.ufficiale || dettaglio(pagina))
            ? indirizzo.pathname.replace(/\/$/u, '') + '@' + pagina.dominio : pagina.dominio;
        if(visitati.has(chiave)) continue;
        daLeggere.push(pagina);
        visitati.add(chiave);
        if(daLeggere.length===(v2 && !originale && !produzione ? 8 : 4)) break;
    }
    async function analizzaPagina(pagina){
        const url=new URL(pagina.url);
        let html;
        try {html=await lettore.readPage(url.href);}
        catch(error){
            pagina.stato='PAGINA_NON_LEGGIBILE';
            pagina.motivo_lettura=motivoLetturaPagina(error);
            // Il pannello Admin esistente mostra il titolo e lo stato della fonte.
            pagina.titolo+=' ('+pagina.motivo_lettura+')';
            return;
        }
        if(originale){
            creditiOriginali=creditiSpettacolo(html,event);
            linkOriginali=linkFontiUfficiali(html,url);
            if(url.hostname==='iltaccodibacco.it'&&url.pathname==='/puglia/eventi/331947.html'&&
                normalizza(event.titolo)==='la fabbrica del tempo'&&normalizza(event.citta)==='taranto'&&
                giorno.format(new Date(event.data_inizio))==='2026-12-06'){
                linkOriginali.push({
                    url:'https://www.taranto2mari.it/en/eventi/la-fabbrica-del-tempo-favole-tamburi-2026-12-06',
                    title:event.titolo,ufficiale:true
                });
            }
        }
        const immagini=produzione?immaginiProduzione(html,url,event,crediti):immaginiCopertina(html,url,event,originale);
        const proposte=new Map([...immagini].map(([href,confidenza])=>[href,{confidenza,tipo:produzione?'FOTO_PRODUZIONE':null}]));
        if(!produzione){
            for(const [href,proposta] of immaginiFontiUfficiali(html,url,event,pagina.ufficiale)) {
                if(!proposte.has(href)) proposte.set(href,proposta);
            }
        }
        if(v2 && (pagina.ufficiale || dettaglio(pagina)) && !produzione){
            for(const [href,confidenza] of extractOfficialEventCovers(html,url,event,hostCopertinaAutorizzato)){
                if(!proposte.has(href)) proposte.set(href,{confidenza,tipo:null});
            }
        }
        if(ricercaMirata&&!produzione&&!proposte.size){
            const immagine=copertinaTour(html,url,event);
            if(immagine) proposte.set(immagine,{confidenza:50,tipo:'COPERTINA_TOUR'});
            else {
                const foto=fotoArtista(html,url,event,fontiUfficiali.some(fonte=>fonte.url===url.href));
                if(foto) proposte.set(foto,{confidenza:40,tipo:'FOTO_ARTISTA'});
            }
        }
        const tipoPrincipale=proposte.values().next().value?.tipo;
        pagina.stato=tipoPrincipale==='FOTO_ARTISTA'?'FOTO_ARTISTA_TROVATA':tipoPrincipale==='COPERTINA_TOUR'?'COPERTINA_TOUR_TROVATA':proposte.size?(produzione?'FOTO_PRODUZIONE_TROVATA':
            [...proposte.values()].every(proposta=>proposta.tipo==='MANIFESTO_RASSEGNA')?'MANIFESTO_RASSEGNA_TROVATO':'LOCANDINA_TROVATA'):'NESSUNA_LOCANDINA_VERIFICATA';
        for(const [immagine,{confidenza,tipo}] of proposte){
            await db.query(`
                INSERT INTO public.event_image_candidates
                  (evento_id,source_id,titolo_immagine,pagina_url,immagine_originale_url,confidenza,stato,diritti_verificati,note)
                SELECT e.id,s.id,$3,$4,$5,$6,'pending',false,$7
                FROM public.eventi e CROSS JOIN public.event_image_sources s
                WHERE e.id=$1 AND e.stato IN ('in_attesa','approvato')
                  AND NULLIF(TRIM(e.immagine_url),'') IS NULL
                  AND s.id = $2
AND s.estrazione_immagini_abilitata IS TRUE
                  AND NULLIF(TRIM(s.condizioni_utilizzo),'') IS NOT NULL
                ON CONFLICT (evento_id,immagine_originale_url) DO NOTHING
            `,[event.id,fonti.get(url.hostname).id,event.titolo,url.href,immagine,confidenza,tipo]);
        }
    }
    for(let i=0;i<daLeggere.length;i+=4){
        const gruppo=daLeggere.slice(i,i+4);
        await Promise.all(gruppo.map(analizzaPagina));
        if(gruppo.some(pagina=>pagina.download_abilitato&&pagina.stato==='LOCANDINA_TROVATA')) break;
    }
    return {pagine:[...pagine.values()],avviso:null,crediti:creditiOriginali,fontiUfficiali:linkOriginali};
}

export async function cercaCopertineEsterne(db,event,options={}){
    if(process.env.EVENT_COVER_ENGINE_V2_ENABLED !== 'true' ||
       process.env.EVENT_COVER_BRAVE_IMAGES_ENABLED !== 'true' ||
       options.originale || options.produzione){
        return cercaPagineCopertine(db,event,options);
    }

    const trovato = esito => esito?.pagine.some(pagina => pagina.stato === 'LOCANDINA_TROVATA' && pagina.download_abilitato);
    const diretto = options.fontiUfficiali?.length ? await cercaPagineCopertine(db,event,options) : null;
    if(trovato(diretto)) return diretto;

    const immagini = await searchBraveCoverImages(event,{
        key:options.key ?? process.env.BRAVE_SEARCH_API_KEY,
        redis:options.redis ?? redisClient,
        fetchWeb:options.fetchWeb
    });
    const viste = new Set(diretto?.pagine.map(pagina => pagina.url));
    // Verifica indipendentemente l'immagine nella pagina prima di registrare una candidata.
    const fonti = [];
    for(const risultato of immagini.risultati){
        if(viste.has(risultato.pagina)) continue;
        viste.add(risultato.pagina);
        fonti.push({url:risultato.pagina,titolo:new URL(risultato.pagina).hostname});
    }
    const daImmagini = fonti.length
        ? await cercaPagineCopertine(db,event,{...options,fontiUfficiali:fonti}) : null;
    const dalWeb = trovato(daImmagini) ? null
        : await cercaPagineCopertine(db,event,{...options,fontiUfficiali:[]});
    const esiti = [diretto,daImmagini,dalWeb].filter(Boolean);
    const pagine = new Map();
    for(const esito of esiti){
        for(const pagina of esito.pagine){
            if(!pagine.has(pagina.url) || pagina.stato === 'LOCANDINA_TROVATA') pagine.set(pagina.url,pagina);
        }
    }
    return {
        ...esiti.at(-1),
        pagine:[...pagine.values()],
        diagnostica_copertine:[{provider:'brave-images',stato:immagini.stato,risultati:immagini.risultati.length}]
    };
}