import {createHash} from 'node:crypto';
import {duplicateMatches,importaCandidato} from './event-tacco-di-bacco-import.service.js';
import {preparaEventoDiscovery} from './sources/event-discovery-import.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
const valid=ok=>{if(!ok)throw Object.assign(Error('Aggiorna il confronto. Dati o autorizzazioni cambiati.'),{reviewConflict:true})};
const lock='LOCK TABLE public.eventi, public.eventi_sorgenti_esterne IN SHARE ROW EXCLUSIVE MODE';
export async function recordDuplicate(tx,source,result,c,ref){
    const {titolo,sede,comune,url,inizio,giorno,ora,categoria}=c;
    const candidate={titolo,sede,comune,url,inizio,giorno,ora,categoria,ref:c.ref};
    const authority={domain:source.dominio,pages:source.pagine_anteprima_eventi,
        api:c.fonte_estrazione==='API',profiles:result.apiAuthorization??[]};
    await tx.query(`INSERT INTO public.event_duplicate_review AS d(source_id,ref,candidate,authority)
        VALUES($1,$2,$3,$4) ON CONFLICT(source_id,ref) DO UPDATE SET
        candidate=excluded.candidate,authority=excluded.authority,seen_at=now() WHERE d.decision IS NULL`,
        [source.id,ref,JSON.stringify(candidate),JSON.stringify(authority)]);
}
async function authorize(tx,id,a){
    valid((await tx.query(`SELECT s.id FROM public.event_image_sources s JOIN public.event_extraction_schedule q
        ON q.source_id=s.id WHERE s.id=$1 AND s.dominio=$2 AND s.estrazione_eventi_abilitata IS TRUE
        AND q.enabled AND s.pagine_anteprima_eventi=$3::text[] FOR SHARE OF s,q`,[id,a.domain,a.pages])).rowCount);
    valid(!a.api||a.profiles.length);
    for(const p of a.profiles)valid((await tx.query(`SELECT id FROM public.event_api_profiles WHERE id=$1
        AND source_id=$2 AND status='approved' AND config_hash=$3 AND revision=$4 AND config_hash=approved_config_hash
        AND config_hash=verified_config_hash AND approved_at IS NOT NULL AND verified_at IS NOT NULL FOR SHARE`,
        [p.id,id,p.config_hash,p.revision])).rowCount);
}
async function inspect(tx,row){
    const matches=(await duplicateMatches(tx,row.candidate)).sort((a,b)=>a.id.localeCompare(b.id));
    return {id:row.id,candidate:row.candidate,matches,version:hash(JSON.stringify([row.candidate,row.authority,matches]))};
}
async function decide(tx,id,body){
    const {key,action,version,target}=body;
    const row=(await tx.query('SELECT id::text,ref,candidate,authority FROM public.event_duplicate_review WHERE source_id=$1 AND id=$2 AND decision IS NULL',[id,key])).rows[0];
    valid(row);
    await authorize(tx,id,row.authority);
    await tx.query(lock);
    const fresh=(await tx.query(`SELECT id::text,ref,candidate,authority FROM public.event_duplicate_review
        WHERE source_id=$1 AND id=$2 AND decision IS NULL AND (candidate->>'inizio')::timestamptz>clock_timestamp() FOR UPDATE`,[id,key])).rows[0];
    valid(fresh&&JSON.stringify(fresh.authority)===JSON.stringify(row.authority));
    const view=await inspect(tx,fresh),c=fresh.candidate;
    valid(view.version===version && fresh.ref==='sha256:'+hash(c.ref));
    valid(!(await tx.query("SELECT 1 FROM public.eventi_sorgenti_esterne WHERE sorgente='web-discovery' AND riferimento_esterno=$1",[fresh.ref])).rowCount);
    let eventId;
    if(action==='new'){
        const result=await importaCandidato(tx,c,'web-discovery',{separate:true});
        valid(result.esito==='inseribili');
        eventId=result.evento_id;
    }else{
        const match=view.matches.find(e=>e.id===target);
        valid(match);
        eventId=match.id;
        if(action==='enrich'){
            valid(match.stato==='in_attesa');
            const changed=await tx.query(`UPDATE public.eventi SET
                luogo_nome=CASE WHEN coalesce(trim(luogo_nome),'')='' THEN $2 ELSE luogo_nome END,
                categoria=CASE WHEN categoria_bloccata=false AND coalesce(nullif(trim(categoria),''),'altro')='altro'
                   AND $3::text IS NOT NULL THEN $3 ELSE categoria END
                WHERE id=$1 AND stato='in_attesa' AND (coalesce(trim(luogo_nome),'')='' OR
                 (categoria_bloccata=false AND coalesce(nullif(trim(categoria),''),'altro')='altro' AND $3::text IS NOT NULL))`,
                [eventId,c.sede,c.categoria&&c.categoria!=='altro'?c.categoria:null]);
            valid(changed.rowCount);
        }
        await tx.query("INSERT INTO public.eventi_sorgenti_esterne(evento_id,sorgente,riferimento_esterno) VALUES($1,'web-discovery',$2)",[eventId,fresh.ref]);
    }
    await tx.query('UPDATE public.event_duplicate_review SET decision=$2,target_id=$3,decided_at=now() WHERE id=$1',[key,action,eventId]);
    return {eventId:String(eventId)};
}
// Replay only a bounded window already processed by the progressive worker. Never advance the cursor.
async function recover(tx,id,start){
    const entry=(await tx.query(`SELECT domain,pages,cursor_pos,payload,extracted_at FROM public.event_extraction_queue WHERE source_id=$1`,[id])).rows[0];
    valid(entry&&start<entry.cursor_pos);
    const source={id,dominio:entry.domain,pagine_anteprima_eventi:entry.pages},result=entry.payload;
    const end=Math.min(start+100,entry.cursor_pos);
    const candidates=new Map();
    for(const event of result.schede.slice(start,end)){
        const {candidato:c}=preparaEventoDiscovery(event);
        if(c)candidates.set(c.ref,{...c,fonte_estrazione:event.fonti_estrazione?.includes('API')?'API':event.fonte_estrazione});
    }
    await authorize(tx,id,{domain:entry.domain,pages:entry.pages,profiles:result.apiAuthorization??[],api:[...candidates.values()].some(c=>c.fonte_estrazione==='API')});
    let found=0;
    for(const c of candidates.values()){
        const ref='sha256:'+hash(c.ref);
        if((await tx.query("SELECT 1 FROM public.eventi_sorgenti_esterne WHERE sorgente='web-discovery' AND riferimento_esterno=$1",[ref])).rowCount)continue;
        if(!(await duplicateMatches(tx,c)).length)continue;
        await recordDuplicate(tx,source,result,c,ref);found++;
    }
    return {end,found};
}
export function reviewRoutes(router,pool,wrap,isId){
    const path='/schedule/:id/duplicates';
    router.get(path,wrap(async(req,res)=>{
        const id=req.params.id,after=req.query.after;
        if(!isId(id)||(after!==undefined&&!isId(after)))return res.sendStatus(400);
        const {rows}=await pool.query(`SELECT d.id::text AS id,candidate,authority FROM public.event_duplicate_review d
          WHERE source_id=$1 AND d.id>$2 AND decision IS NULL AND (candidate->>'inizio')::timestamptz>now()
          AND NOT EXISTS(SELECT 1 FROM public.eventi_sorgenti_esterne x WHERE x.sorgente='web-discovery' AND x.riferimento_esterno=d.ref)
          ORDER BY d.id LIMIT 6`,[id,after??0]);
        const queue=(await pool.query('SELECT cursor_pos FROM public.event_extraction_queue WHERE source_id=$1',[id])).rows[0];
        const items=[];
        for(const row of rows.slice(0,5))items.push(await inspect(pool,row));
        res.json({items,more:rows.length>5,processed:queue?.cursor_pos??0});
    }));
    router.post(path,wrap(async(req,res)=>{
        const id=req.params.id,b=req.body??{};
        if(!isId(id)||!(['link','enrich','new'].includes(b.action)&&isId(b.key)&&typeof b.version==='string'||
            b.action==='recover'&&Number.isSafeInteger(b.start)&&b.start>=0&&b.start%100===0))return res.sendStatus(400);
        const tx=await pool.connect();
        try{
            await tx.query('BEGIN');
            await tx.query("SET LOCAL lock_timeout='3s'");
            const result=b.action==='recover'?await recover(tx,id,b.start):await decide(tx,id,b);
            await tx.query('COMMIT');
            res.json(result);
        }catch(e){
            await tx.query('ROLLBACK');
            if(e.reviewConflict||e.code==='23505')return res.status(409).json({message:'Confronto non più valido. Ricarica i dati.'});
            throw e;
        }finally{tx.release()}
    }));
}
