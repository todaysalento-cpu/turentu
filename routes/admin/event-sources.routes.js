import {reviewRoutes} from '../../services/eventi/event-duplicate-review.service.js';
import { createEventApiProfilesRouter } from './event-api-profiles.routes.js';
import {createHash,createHmac} from 'node:crypto';
import jwt from 'jsonwebtoken';
import {JWT_SECRET} from '../../config/security.js';
import {giornoItaliano} from '../../services/eventi/sources/event-preview.js';
import {preparaEventoDiscovery} from '../../services/eventi/sources/event-discovery-import.js';
import {discoverEventSources} from '../../services/eventi/sources/event-source-discovery.js';
import {pool} from '../../db/db.js';
import {extractEventSource} from '../../services/eventi/event-extraction-orchestrator.service.js';
import {registerDiscoveredApiProfiles} from '../../services/eventi/event-api-profile-registration.service.js';
import {createDynamicAutoEnqueue} from '../../services/eventi/event-dynamic-auto-enqueue.service.js';
import {candidatoImportabile,importaEventiFonte} from '../../services/eventi/event-tacco-di-bacco-import.service.js';
import { registraGestioneEventi } from './event-catalog.routes.js';
import express from 'express';
import {fonteAnteprimaDisponibile,leggiAnteprimaEventi} from '../../services/eventi/sources/event-preview-registry.js';

const router = express.Router();
registraGestioneEventi(router);
const cache = new Map();
const importCache = new Map();
const MAX_CACHE = 100;
function invalidatePreview(key) { cache.delete(key); importCache.delete(key); }
function prune(map) {
    for (const [key,value] of map) if (!value.pending && value.scadenza <= Date.now()) map.delete(key);
}
function previewTtl(result) {
    switch(result?.stato_estrazione) {
        case 'BUSY': return 5000;
        case 'PARTIAL': return 30000;
        case 'RATE_LIMITED': return 300000;
        case 'NOT_AUTHORIZED': return 0;
        case 'CONTENUTI_DINAMICI': return 5000;
        default: return 300000;
    }
}
function apiMetadata(evento) {
    const api = evento.fonte_estrazione === 'API' || evento.fonti_estrazione?.includes('API');
    return api ? {fonte_estrazione:'API',imageCandidates:Array.isArray(evento.imageCandidates)
        ? evento.imageCandidates.filter(v=>typeof v==='string' && v.length<=2048).slice(0,12):[]} : {};
}
router.use('/api-profili', createEventApiProfilesRouter({
    db: pool,
    invalidate: dominio => invalidatePreview('web-' + dominio)
}));
const chiaveDiscovery = createHmac('sha256',JWT_SECRET).update('admin-event-discovery-import').digest();
let ricercaFontiInCorso = false;
const idFonteWeb = /^web-([a-z0-9.-]{1,253})$/u;

async function anteprimaFonte(fonte) {
    const dominio=fonte.match(idFonteWeb)?.[1];
    if(!dominio) return leggiAnteprimaEventi(fonte);
    const {rows:[riga]}=await pool.query(
        'SELECT pagine_anteprima_eventi FROM public.event_image_sources WHERE dominio=$1 AND discovery_abilitata IS TRUE',[dominio]
    );
    if(!riga?.pagine_anteprima_eventi?.length) return null;
    const dynamicEnqueue = process.env.EVENT_DYNAMIC_RENDER_ENABLED === 'true'
        ? createDynamicAutoEnqueue() : null;
    const estrazione=await extractEventSource(pool,dominio,riga.pagine_anteprima_eventi,{dynamicEnqueue});
    const {schede,pagine,apiCandidates,apiDiagnostics,apiExecution}=estrazione;
    const apiRegistration=await registerDiscoveredApiProfiles(pool, dominio, apiCandidates, {
  permission: 'discovery_abilitata'
});
    const oggi=giornoItaliano(new Date());
    const candidati=schede.flatMap(evento=>{
        const {mancanti,candidato,giorno,ora,inizio}=preparaEventoDiscovery(evento);
        if(candidato) return [{...candidato,immagine:evento.immagine,
            ...apiMetadata(evento),
            esito:'CANDIDATO',dati_da_verificare:[]}];
        if(mancanti.includes('evento già iniziato')||(giorno??evento.data.slice(0,10))<oggi) return [];
        const ref=createHash('sha256').update(JSON.stringify([evento.url,evento.titolo,evento.data])).digest('hex');
        return [{...evento,...apiMetadata(evento),ref,giorno:giorno??evento.data.slice(0,10),ora,inizio,
            esito:'DA_VERIFICARE',dati_da_verificare:mancanti}];
    });
    const stato_estrazione=['RATE_LIMITED','BUSY','PARTIAL','NOT_AUTHORIZED'].includes(estrazione.stato_estrazione) ? estrazione.stato_estrazione : candidati.length
        ? (candidati.some(candidatoImportabile)?'EVENTI_TROVATI':'DATI_INCOMPLETI')
        : schede.length?'SOLO_EVENTI_PASSATI'
        : pagine.some(pagina=>pagina.dinamica)?'CONTENUTI_DINAMICI':'NESSUN_EVENTO_RICONOSCIUTO';
    return {sorgente:fonte,candidati,totale_candidati:candidati.length,stato_estrazione,pagine,apiRegistration,apiDiagnostics,apiExecution};
}

router.get('/discovery/fonti',async (req,res,next)=>{
    try {
        const {rows}=await pool.query(
            'SELECT dominio,nome FROM public.event_image_sources WHERE cardinality(pagine_anteprima_eventi)>0 ORDER BY nome,dominio'
        );
        res.set('Cache-Control','private, no-store');
        return res.json({fonti:rows.map(fonte=>({id:'web-'+fonte.dominio,label:fonte.nome||fonte.dominio}))});
    } catch(error) { return next(error); }
});

router.post('/discovery/fonti',async (req,res,next)=>{
    const token=req.body?.fonte;
    if(typeof token!=='string'||!token.length||token.length>18000){
        return res.status(400).json({message:'Fonte non valida.'});
    }
    let fonte;
    try {
        ({fonte}=jwt.verify(token,chiaveDiscovery,{
            algorithms:['HS256'],subject:String(req.user.id),audience:'salva-fonte-web'
        }));
    } catch {
        return res.status(409).json({message:'Risultato scaduto o non valido. Ripeti la ricerca.'});
    }
    try {
        await pool.query(
            'INSERT INTO public.event_image_sources(nome,dominio,pagine_anteprima_eventi) VALUES ($1,$1,$2::text[]) '+
            'ON CONFLICT (dominio) DO UPDATE SET pagine_anteprima_eventi=EXCLUDED.pagine_anteprima_eventi',
            [fonte.dominio,fonte.pagine]
        );
        const id='web-'+fonte.dominio;
        invalidatePreview(id);
        return res.json({success:true,id});
    } catch(error) { return next(error); }
});


router.post('/discovery',async (req,res,next)=>{
    const query=typeof req.body?.query==='string'?req.body.query.trim():'';
    if(query.length<3||query.length>150) return res.status(400).json({message:'Inserisci da 3 a 150 caratteri.'});
    const key=process.env.BRAVE_SEARCH_API_KEY;
    if(!key) return res.status(503).json({message:'Chiave Brave Search non configurata.'});
    if(ricercaFontiInCorso) return res.status(429).json({message:'Una ricerca fonti è già in corso. Riprova tra poco.'});
    ricercaFontiInCorso=true;
    res.set('Cache-Control','private, no-store');
    try {
        const dynamicEnqueue = process.env.EVENT_DYNAMIC_RENDER_ENABLED === 'true'
            ? createDynamicAutoEnqueue() : null;
        const fonti=await discoverEventSources(query,{db:pool,key,dynamicEnqueue,includeApiCandidates:true});
        const subject=String(req.user.id);
        for (const fonte of fonti) {
            fonte.apiRegistration=await registerDiscoveredApiProfiles(pool, fonte.dominio, fonte.apiCandidates, {
  permission: 'discovery_abilitata'
});
            delete fonte.apiCandidates;
            const pagine=fonte.pagine.filter(pagina=>pagina.leggibile!==false&&pagina.url.length<=2048).map(pagina=>pagina.url);
            fonte.salvataggio=pagine.length?jwt.sign({fonte:{dominio:fonte.dominio,pagine}},chiaveDiscovery,{
                algorithm:'HS256',expiresIn:'30m',subject,audience:'salva-fonte-web'
            }):null;
            fonte.schede=fonte.schede.map(evento=>{
                const {mancanti,candidato}=preparaEventoDiscovery(evento);
                const selezione=candidato?jwt.sign({candidato:{...candidato,...apiMetadata(evento)}},chiaveDiscovery,{
                    algorithm:'HS256',expiresIn:'30m',subject
                }):null;
                return {...evento,mancanti,selezione,ref:candidato?.ref};
            });
        }
        return res.json({success:true,fonti});
    } catch(error) {
        return next(error);
    } finally {
        ricercaFontiInCorso=false;
    }
});

router.post('/discovery/importa',async (req,res,next)=>{
    const {selezioni}=req.body??{};
    if(!Array.isArray(selezioni)||!selezioni.length||selezioni.length>50||
        selezioni.some(token=>typeof token!=='string'||!token.length||token.length>40000)){
        return res.status(400).json({message:'Seleziona da 1 a 50 eventi.'});
    }
    const candidati=new Map();
    try {
        for(const token of selezioni){
            const {candidato}=jwt.verify(token,chiaveDiscovery,{
                algorithms:['HS256'],subject:String(req.user.id)
            });
            candidati.set(candidato.ref,candidato);
        }
    } catch {
        return res.status(409).json({message:'Selezione scaduta o non valida. Ripeti la ricerca.'});
    }
    let db;
    try {
        db=await pool.connect();
        const esito=await importaEventiFonte(db,{candidati:[...candidati.values()]},'web-discovery',{applica:true});
        res.set('Cache-Control','private, no-store');
        return res.json({success:true,...esito});
    } catch(error) {
        return next(error);
    } finally {
        db?.release();
    }
});

router.get('/anteprima/:fonte',async (req,res)=>{
    const {fonte}=req.params;
    if(!fonteAnteprimaDisponibile(fonte)&&!idFonteWeb.test(fonte)) return res.status(404).json({message:'Fonte non disponibile.'});
    res.set('Cache-Control','private, no-store');
    try {
        prune(cache); prune(importCache);
        let richiesta=cache.get(fonte);
        if(!richiesta){
            if(cache.size>=MAX_CACHE) return res.status(503).json({message:'Troppe anteprime attive.'});
            richiesta={pending:true,scadenza:Infinity};
            cache.set(fonte,richiesta);
            richiesta.promessa=Promise.resolve().then(()=>anteprimaFonte(fonte)).then(result=>{
                richiesta.pending=false;
                richiesta.scadenza=Date.now()+previewTtl(result);
                if(cache.get(fonte)===richiesta){
                    if(!result || result.stato_estrazione==='NOT_AUTHORIZED') invalidatePreview(fonte);
                    else if(result.candidati?.length){
                        if(importCache.size>=MAX_CACHE && !importCache.has(fonte)) importCache.delete(importCache.keys().next().value);
                        importCache.set(fonte,{scadenza:Date.now()+300000,promessa:Promise.resolve(result)});
                    }
                }
                return result;
            },error=>{
                richiesta.pending=false;
                richiesta.scadenza=Date.now()+15000;
                throw error;
            });
        }
        const risultato=await richiesta.promessa;
        if(!risultato){
            return res.status(404).json({message:'Fonte non disponibile.'});
        }
        return res.json({...risultato,candidati:risultato.candidati.map(evento=>({
            ...evento,
            importabile:candidatoImportabile(evento)&&(fonte!=='tacco-di-bacco'||evento.esito==='CANDIDATO')
        }))});
    } catch (error) {
        console.error('Anteprima eventi fallita',fonte,error.message);
        return res.status(502).json({message:'La fonte non risponde o la programmazione non è leggibile. Riprova tra poco.'});
    }
});

router.post('/importa/:fonte',async (req,res,next)=>{
    const {fonte}=req.params;
    if(!fonteAnteprimaDisponibile(fonte)&&!idFonteWeb.test(fonte)) return res.status(404).json({message:'Fonte non disponibile.'});
    const {refs,completamento}=req.body??{};
    if(!Array.isArray(refs)||!refs.length||refs.length>100||
        refs.some(ref=>typeof ref!=='string'||!ref.length||ref.length>2048)||
        (completamento!==undefined&&(refs.length!==1||!completamento||
            typeof completamento!=='object'||Array.isArray(completamento)))){
        return res.status(400).json({message:'Selezione degli eventi non valida.'});
    }
    const richiesta=importCache.get(fonte);
    if(!richiesta||richiesta.scadenza<Date.now()){
        return res.status(409).json({message:'Aggiorna l’anteprima prima di importare.'});
    }
    let db;
    try {
        const anteprima=await richiesta.promessa;
        if(importCache.get(fonte)!==richiesta) return res.status(409).json({message:"Anteprima modificata. Aggiorna e riprova."});
        if(idFonteWeb.test(fonte)){
            const {rows}=await pool.query("SELECT id FROM public.event_image_sources WHERE dominio=$1 AND estrazione_eventi_abilitata IS TRUE",[fonte.match(idFonteWeb)[1]]);
            if(!rows.length) return res.status(409).json({message:"Fonte non autorizzata."});
        }
        if(!anteprima) return res.status(404).json({message:'Fonte non disponibile.'});
        const selezione=new Set(refs);
        const candidati=anteprima.candidati.filter(evento=>selezione.has(evento.ref));
        if(candidati.length!==selezione.size){
            return res.status(409).json({message:'La selezione è cambiata. Aggiorna l’anteprima e riprova.'});
        }
        if(completamento){
            const evento={...candidati[0]};
            const campi=new Map([['comune','comune'],['sede','sede'],['ora','orario']]);
            for(const [campo,etichetta] of campi){
                const valore=completamento[campo];
                if(valore!==undefined&&(!evento[campo]||evento.dati_da_verificare?.includes(etichetta))){
                    if(typeof valore!=='string'||!valore.trim()||valore.length>200){
                        return res.status(400).json({message:'Compila i dati mancanti con valori validi.'});
                    }
                    evento[campo]=valore.trim();
                    if(campo==='ora') evento.inizio=null;
                }
            }
            if(!candidatoImportabile(evento)){
                return res.status(400).json({message:'Servono comune, sede e orario nel formato HH:MM.'});
            }
            evento.esito='CANDIDATO';
            candidati[0]=evento;
        }
        db=await pool.connect();
        const esito=await importaEventiFonte(db,{candidati},idFonteWeb.test(fonte)?'web-discovery':fonte,{applica:true});
        res.set('Cache-Control','private, no-store');
        return res.json({success:true,...esito});
    } catch(error) {
        return next(error);
    } finally {
        db?.release();
    }
});

// V3.5.9: schedule management, inherited admin authorization.
const scheduleId=v=>typeof v==='string' && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v)<=9223372036854775807n;
const scheduleHandler=fn=>async(req,res,next)=>{res.set('Cache-Control','private, no-store');try{await fn(req,res);}catch(e){next(e);}};
router.get('/schedule',scheduleHandler(async(req,res)=>{
    const {rows}=await pool.query(`SELECT s.id::text AS source_id,s.nome,s.dominio,s.estrazione_eventi_abilitata AS estrazione_eventi_abilitata,COALESCE(cardinality(s.pagine_anteprima_eventi),0) AS pages,COALESCE(q.enabled,false) AS enabled,COALESCE(q.status,'disabled') AS status,q.next_run_at,q.last_started_at,q.last_completed_at,q.last_success_at,q.total_runs,q.total_imported,q.consecutive_failures,q.frequency_hours,q.last_result,
 (SELECT count(*)::int FROM public.event_duplicate_review d WHERE d.source_id=s.id AND d.decision IS NULL AND (d.candidate->>'inizio')::timestamptz>now()) AS pending_duplicates FROM public.event_image_sources s LEFT JOIN public.event_extraction_schedule q ON q.source_id=s.id ORDER BY s.nome,s.id`);
    res.json({fonti:rows,workerEnabled:process.env.EVENT_EXTRACTION_WORKER_ENABLED==='true',autoImportEnabled:process.env.EVENT_EXTRACTION_AUTO_IMPORT_ENABLED==='true'});
}));
router.get('/schedule/stats',scheduleHandler(async(req,res)=>{
    const {rows}=await pool.query(`SELECT count(*) FILTER(WHERE enabled) AS enabled,count(*) FILTER(WHERE enabled AND next_run_at<=NOW()) AS due,COALESCE(sum(total_imported),0) AS imported,count(*) FILTER(WHERE status='running') AS running FROM public.event_extraction_schedule`);res.json(rows[0]);
}));
async function setSchedule(ids,enabled){
    return pool.query(`INSERT INTO public.event_extraction_schedule AS q(source_id,enabled,status,next_run_at) SELECT id,$2,CASE WHEN $2 THEN 'pending' ELSE 'disabled' END,NOW() FROM public.event_image_sources WHERE id=ANY($1::bigint[]) AND (NOT $2 OR (estrazione_eventi_abilitata IS TRUE AND cardinality(pagine_anteprima_eventi)>0)) ON CONFLICT(source_id) DO UPDATE SET enabled=EXCLUDED.enabled,status=CASE WHEN q.status='running' THEN q.status ELSE EXCLUDED.status END,next_run_at=CASE WHEN q.enabled AND EXCLUDED.enabled THEN q.next_run_at ELSE NOW() END,updated_at=NOW() RETURNING source_id::text,enabled,status`,[ids,enabled]);
}
router.patch('/schedule/:id',scheduleHandler(async(req,res)=>{
    if(!scheduleId(req.params.id)||typeof req.body?.enabled!=='boolean')return res.status(400).json({message:'Invalid schedule'});
    const {rows}=await setSchedule([req.params.id],req.body.enabled);if(!rows.length)return res.status(409).json({message:'Source unavailable'});res.json(rows[0]);
}));
router.post('/schedule/bulk',scheduleHandler(async(req,res)=>{
    const {ids,enabled}=req.body??{};if(!Array.isArray(ids)||!ids.length||ids.length>100||!ids.every(scheduleId)||typeof enabled!=='boolean')return res.status(400).json({message:'Invalid selection'});
    const {rows}=await setSchedule([...new Set(ids)],enabled);res.json({updated:rows,skipped:[...new Set(ids)].filter(id=>!rows.some(r=>r.source_id===id))});
}));
router.post('/schedule/:id/run',scheduleHandler(async(req,res)=>{
    if(!scheduleId(req.params.id))return res.status(400).json({message:'Invalid source'});
    const {rows}=await pool.query(`UPDATE public.event_extraction_schedule q SET next_run_at=NOW(),status='pending',updated_at=NOW() FROM public.event_image_sources s WHERE q.source_id=$1 AND s.id=q.source_id AND q.enabled AND s.estrazione_eventi_abilitata IS TRUE AND cardinality(s.pagine_anteprima_eventi)>0 AND q.status NOT IN ('running','rate_limited') RETURNING q.source_id::text,q.next_run_at`,[req.params.id]);
    if(!rows.length)return res.status(409).json({message:'Source disabled, running or rate limited'});res.status(202).json(rows[0]);
}));
router.patch('/schedule/:id/frequency',scheduleHandler(async(req,res)=>{
    const hours=req.body?.hours;
    if(!scheduleId(req.params.id)||![null,1,3,6,12,24,48,168].includes(hours))
        return res.status(400).json({message:'Frequenza non valida'});
    const {rows}=await pool.query(`UPDATE public.event_extraction_schedule
      SET frequency_hours=$2,updated_at=NOW()
      WHERE source_id=$1 AND status <> 'running' RETURNING frequency_hours`,[req.params.id,hours]);
    if(!rows.length)return res.status(409).json({message:'Programmazione assente o in corso'});
    res.json(rows[0]);
}));
router.get('/schedule/:id/history',scheduleHandler(async(req,res)=>{
    if(!scheduleId(req.params.id))return res.sendStatus(400);
    const {rows}=await pool.query('SELECT recent_runs FROM public.event_extraction_schedule WHERE source_id=$1',[req.params.id]);
    res.json({runs:rows[0]?.recent_runs??[]});
}));

reviewRoutes(router,pool,scheduleHandler,scheduleId);
export default router;
