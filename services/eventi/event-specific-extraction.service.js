import {anteprimaTaccoDiBacco} from './sources/tacco-di-bacco.js';
import {anteprimaAndiamoInPuglia} from './sources/andiamo-in-puglia.js';
import {anteprimaPugliaCulture} from './sources/puglia-culture.js';
import {anteprimaUnpliPuglia} from './sources/unpli-puglia.js';
import {createEventImageNetwork} from './event-image-network.service.js';
const registry = new Map([
 ['iltaccodibacco.it',['tacco-di-bacco','https://iltaccodibacco.it/puglia/',anteprimaTaccoDiBacco,25]],
 ['andiamoinpuglia.it',['andiamo-in-puglia','https://andiamoinpuglia.it/feed/eventi.ics',anteprimaAndiamoInPuglia,1000]],
 ['www.pugliaculture.it',['puglia-culture','https://www.pugliaculture.it/ricerca-eventi/?pagina_corrente=circuito',anteprimaPugliaCulture,1000]],
 ['www.prolocopuglia.it',['unpli-puglia','https://www.prolocopuglia.it/wp-json/wp/v2/posts',anteprimaUnpliPuglia,25]]
]);
export async function extractSpecific(db,domain,urls,{network=createEventImageNetwork}={}) {
 const config=registry.get(domain); if(!config)return null;
 const [source,seed,parse,limite]=config;

 let offset=0;
 if(source==='tacco-di-bacco'){
  const saved=await db.query(`SELECT q.last_result FROM public.event_extraction_schedule q JOIN public.event_image_sources s ON s.id=q.source_id WHERE s.dominio=$1 ORDER BY q.updated_at DESC LIMIT 1`,[domain]);
  const next=Number(saved.rows[0]?.last_result?.specificDiagnostics?.nextOffset ?? 0);
  if(Number.isSafeInteger(next) && next>=0) offset=next;
 }
if(!urls?.some(u=>{try {const x=new URL(u),y=new URL(seed);return x.origin===y.origin&&x.pathname===y.pathname&&x.search===y.search;}catch{return false;}}))return null;
 const authorized=async()=> (await db.query('SELECT id FROM public.event_image_sources WHERE dominio=$1 AND estrazione_eventi_abilitata IS TRUE AND pagine_anteprima_eventi=$2::text[]',[domain,urls])).rows.length>0;
 if(!await authorized())return {schede:[],pagine:[],stato_estrazione:'NOT_AUTHORIZED'};
 const reader=network({domains:new Set([domain]),maxPageCrawlDelay:8});
 let requests=0,bytes=0;const deadline=Date.now()+120000;
 const fetchFonte=async value=>{
  if(++requests>55||Date.now()>deadline)throw Error('SPECIFIC_BUDGET');
  if(!await authorized())throw Error('NOT_AUTHORIZED');
  const u=new URL(value);if(u.hostname!==domain||u.protocol!=='https:'||u.username||u.password||u.port)throw Error('URL_NOT_ALLOWED');
  const text=await (source==='unpli-puglia'?reader.readJson(u.href):u.pathname.endsWith('.ics')||u.searchParams.get('az')==='ics'?reader.readCalendar(u.href):reader.readPage(u.href));
  bytes+=Buffer.byteLength(text);if(bytes>8388608)throw Error('SPECIFIC_BYTE_LIMIT');
  return {ok:true,text:async()=>text,json:async()=>JSON.parse(text)};
 };
 const result=await parse({limite,offset,fetchFonte,fetchArticoli:fetchFonte});
 if(!await authorized())return {schede:[],pagine:[],stato_estrazione:'NOT_AUTHORIZED'};
 const schede=[];let review=0;
 for(const c of result.candidati??[]){
  let url;try{url=new URL(c.url);if(url.protocol!=='https:'||url.hostname!==domain||url.username||url.password||url.port)throw Error();}catch{review++;continue;}
  const titolo=c.titolo??c.titolo_articolo;if(!titolo||!c.giorno){review++;continue;}
  schede.push({titolo,comune:c.comune??'',sede:c.sede??'',data:c.inizio??(c.giorno+(c.ora?'T'+c.ora:'')),url:url.href,categoria:c.categoria??null,immagine:c.immagine??null,imageCandidates:source==='tacco-di-bacco' && c.immagine ? [c.immagine] : undefined,strutturato:true,fonte_estrazione:'SPECIFIC',fonti_estrazione:['SPECIFIC'],specificRef:c.ref,specificSource:source});
 }
 const partial=source==='tacco-di-bacco'&&(Number(result.prossimo_offset??0)>0||result.schede_non_leggibili>0)||result.totale_candidati>schede.length||source==='unpli-puglia';
 return {schede,specificReview:result.schede_da_verificare??[],pagine:[{url:seed,leggibile:true,eventi:schede.length}],apiCandidates:[],apiExecution:[],apiAuthorization:[],stato_estrazione:partial?'PARTIAL':'COMPLETED',specificDiagnostics:{source,requests,review:review+(result.schede_da_verificare?.length??0),detected:result.schede_rilevate??result.letti??result.schede??result.articoli??0,read:result.schede_lette??null,unreadable:result.schede_non_leggibili??0,batchOffset:result.offset??0,nextOffset:result.prossimo_offset??0,batchSize:result.batch_size??null,batchComplete:result.batch_completato??null}};
}
