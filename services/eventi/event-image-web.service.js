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

function eventiJson(value) {
    if(Array.isArray(value)) return value.flatMap(eventiJson);
    if(!value||typeof value!=='object') return [];
    return [
        ...([value['@type']].flat().some(tipo=>typeof tipo==='string'&&tipo.endsWith('Event'))?[value]:[]),
        ...eventiJson(value['@graph'])
    ];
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
        if(url?.hostname===pagina.hostname) candidati.set(url.href,confidenza);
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
    return candidati;
}

async function pagineBrave(event,key,fetchWeb) {
    const url=new URL('https://api.search.brave.com/res/v1/web/search');
    const data=giorno.format(new Date(event.data_inizio));
    const query=[event.titolo,event.citta,event.luogo_nome,data.slice(0,4),'evento locandina']
        .filter(Boolean).join(' ').slice(0,450).split(/\s+/).slice(0,65).join(' ');
    url.search=new URLSearchParams({q:query,count:'6',country:'IT',search_lang:'it'});
    const response=await fetchWeb(url,{headers:{Accept:'application/json','X-Subscription-Token':key},
        signal:AbortSignal.timeout(6000),redirect:'error'});
    if(!response.ok) throw new Error('RICERCA_WEB_HTTP_'+response.status);
    const risultato=await response.json();
    return Array.isArray(risultato.web?.results)?risultato.web.results.slice(0,6):[];
}

export async function cercaCopertineEsterne(db,event,{originale=false,
    key=process.env.BRAVE_SEARCH_API_KEY,fetchWeb=fetch,network=createEventImageNetwork}={}) {
    let risultati;
    if(originale){
        const {rows:[riga]}=await db.query(`
            SELECT e.descrizione FROM public.eventi e WHERE e.id=$1 AND EXISTS (
                SELECT 1 FROM public.eventi_sorgenti_esterne s WHERE s.evento_id=e.id
                  AND s.sorgente IN ('puglia-culture','tacco-di-bacco','andiamo-in-puglia','unpli-puglia')
            )
        `,[event.id]);
        const pagina=riga?.descrizione?.match(/^Fonte: (https:\/\/\S+)$/)?.[1];
        risultati=pagina?[{url:pagina,titolo:event.titolo}]:[];
    }else{
        if(!key) return {pagine:[],avviso:'Configura BRAVE_SEARCH_API_KEY per estendere la ricerca al web.'};
        try {risultati=await pagineBrave(event,key,fetchWeb);}
        catch {return {pagine:[],avviso:'La ricerca web non è disponibile. Riprova tra poco.'};}
    }
    const pagine=new Map();
    for(const risultato of risultati){
        const url=paginaHttps(risultato.url);
        if(url&&!pagine.has(url.href)) pagine.set(url.href,{
            url:url.href,titolo:String(risultato.title??risultato.titolo??url.hostname).slice(0,180)
        });
    }
    const domini=[...new Set([...pagine.keys()].map(url=>new URL(url).hostname))];
    if(!domini.length) return {pagine:[],avviso:null};
    const {rows}=await db.query(`
        SELECT id,dominio FROM public.event_image_sources
        WHERE dominio=ANY($1::text[]) AND ricerca_abilitata
          AND NULLIF(TRIM(condizioni_utilizzo),'') IS NOT NULL
    `,[domini]);
    const autorizzate=new Map(rows.map(fonte=>[fonte.dominio,fonte.id]));
    const lettore=network({domains:new Set(autorizzate.keys())});
    const daLeggere=[...pagine.keys()].filter(url=>autorizzate.has(new URL(url).hostname)).slice(0,2);
    await Promise.all(daLeggere.map(async valore=>{
        const url=new URL(valore);
        let html;
        try {html=await lettore.readPage(url.href);} catch {return;}
        for(const [immagine,confidenza] of immaginiCopertina(html,url,event,originale)){
            await db.query(`
                INSERT INTO public.event_image_candidates
                  (evento_id,source_id,titolo_immagine,pagina_url,immagine_originale_url,confidenza,stato,diritti_verificati)
                SELECT e.id,s.id,$3,$4,$5,$6,'pending',false
                FROM public.eventi e CROSS JOIN public.event_image_sources s
                WHERE e.id=$1 AND e.stato IN ('in_attesa','approvato')
                  AND NULLIF(TRIM(e.immagine_url),'') IS NULL
                  AND s.id=$2 AND s.ricerca_abilitata
                  AND NULLIF(TRIM(s.condizioni_utilizzo),'') IS NOT NULL
                ON CONFLICT (evento_id,immagine_originale_url) DO NOTHING
            `,[event.id,autorizzate.get(url.hostname),event.titolo,url.href,immagine,confidenza]);
        }
    }));
    return {pagine:[...pagine.values()],avviso:null};
}
