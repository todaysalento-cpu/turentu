import { registraCategorieEventi } from './event-category.routes.js';
import { inspectCoverReuse } from '../../services/eventi/event-cover-duplicate.service.js';
import {
    rankCoverCandidates,
    recommendCoverCandidate,
    getCandidateQuality
} from '../../services/eventi/event-cover-quality-ranking.service.js';
import { COVER_QUALITY_VERSION } from '../../services/eventi/event-cover-quality.service.js';
import { cercaCopertineEsterne, copertinaSpecificaAndiamo } from '../../services/eventi/event-image-web.service.js';
import { searchEventImages } from '../../services/eventi/event-image-search.service.js';
import { registraImmaginiRegionali } from '../../services/eventi/event-image-weareinpuglia.service.js';
import { pool } from '../../db/db.js';
import { publishManualEventImage } from '../../services/eventi/event-image-manual.service.js';

const campi = 'id, titolo, categoria, data_inizio, data_fine, luogo_nome, citta, stato, immagine_url, categoria_originale, categoria_normalizzata, sottocategoria_normalizzata, categoria_confidence, categoria_metodo, categoria_bloccata, categoria_versione';
const idValido = id => /^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= 2147483647;

export function registraGestioneEventi(router, { db=pool, salvaCopertina=publishManualEventImage, cercaRegionali=registraImmaginiRegionali, cercaSpettacoli=searchEventImages, cercaEsterne=cercaCopertineEsterne }={}) {
registraCategorieEventi(router, { db });
router.get('/catalogo', async (_req,res,next)=>{
    try {
        const qualityEnabled =
            process.env.EVENT_COVER_QUALITY_ENABLED === 'true';

        const qualityFields = qualityEnabled ? `
            ,q.quality_score AS cover_quality_score
            ,q.technical_score AS cover_technical_score
            ,q.aesthetic_score AS cover_aesthetic_score
            ,q.relevance_score AS cover_relevance_score
            ,q.provisional_score AS cover_provisional_score
            ,COALESCE(q.coverage,0) AS cover_quality_coverage
            ,COALESCE(q.quality_status,'pending') AS cover_quality_status
            ,q.quality_metrics AS cover_quality_metrics
            ,q.quality_version AS cover_quality_version

            ,q.quality_metrics->>'visualSource'
                AS cover_visual_source

            ,q.quality_metrics->>'visualClassification'
                AS cover_visual_classification

            ,CASE
                WHEN jsonb_typeof(
                    q.quality_metrics->'localVisualScore'
                ) = 'number'
                THEN (
                    q.quality_metrics->>'localVisualScore'
                )::numeric
                ELSE NULL
             END AS cover_local_visual_score

            ,CASE
                WHEN jsonb_typeof(
                    q.quality_metrics->'localVisualCoverage'
                ) = 'number'
                THEN (
                    q.quality_metrics->>'localVisualCoverage'
                )::numeric
                ELSE 0
             END AS cover_local_visual_coverage

            ,CASE
                WHEN jsonb_typeof(
                    q.quality_metrics->'visualScore'
                ) = 'number'
                THEN (
                    q.quality_metrics->>'visualScore'
                )::numeric
                ELSE NULL
             END AS cover_visual_score

            ,CASE
                WHEN jsonb_typeof(
                    q.quality_metrics->'visualCoverage'
                ) = 'number'
                THEN (
                    q.quality_metrics->>'visualCoverage'
                )::numeric
                ELSE 0
             END AS cover_visual_coverage

            ,CASE
                WHEN jsonb_typeof(
                    (
    CASE
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailClarityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailClarityScore'
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailReadabilityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailReadabilityScore'
        ELSE NULL
    END
)
                ) = 'number'
                THEN (
                    ((
    CASE
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailClarityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailClarityScore'
        WHEN jsonb_typeof(
            q.quality_metrics->'thumbnailReadabilityScore'
        ) = 'number'
        THEN q.quality_metrics->'thumbnailReadabilityScore'
        ELSE NULL
    END
) #>> '{}')
                )::numeric
                ELSE NULL
             END AS cover_thumbnail_score
            ,q.analyzed_at AS cover_quality_analyzed_at
        ` : '';

        const qualityJoin = qualityEnabled ? `
            LEFT JOIN LATERAL (
  SELECT r.*
  FROM public.event_cover_quality_results r
  WHERE r.evento_id = e.id
    AND r.immagine_url = e.immagine_url
    AND r.quality_version IN ($1, '3.0.0')
  ORDER BY CASE WHEN r.quality_metrics->>'scoringVersion' = r.quality_version AND r.quality_metrics->>'visualCoverage' = '100' AND CASE WHEN jsonb_typeof(r.quality_metrics->'visualScore') = 'number' THEN (r.quality_metrics->>'visualScore')::numeric BETWEEN 0 AND 100 ELSE FALSE END THEN 0 ELSE 1 END,
    CASE WHEN r.quality_version = $1 THEN 0 ELSE 1 END,
    r.analyzed_at DESC
  LIMIT 1
) q ON TRUE
        ` : '';

        const {rows}=await db.query(`
            SELECT ${campi.split(',').map(c=>'e.'+c.trim()).join(', ')},
            ARRAY(
                SELECT DISTINCT s.sorgente
                FROM public.eventi_sorgenti_esterne s
                WHERE s.evento_id=e.id
                  AND NULLIF(TRIM(s.sorgente),'') IS NOT NULL
                ORDER BY s.sorgente
            ) AS fonti,
            to_char(e.created_at AT TIME ZONE 'Europe/Rome','YYYY-MM-DD') AS inserted_day,
            COALESCE(e.lat BETWEEN -90 AND 90 AND e.lng BETWEEN -180 AND 180 AND e.lat<>0 AND e.lng<>0,false) AS gps_ok,
            COALESCE(NULLIF(trim(e.descrizione),'') IS NOT NULL AND trim(e.descrizione) !~* '^fonte:[[:space:]]*[^[:space:]]+[[:space:]]*$',false) AS description_ok
            ${qualityFields}
            FROM public.eventi e
            ${qualityJoin}
            WHERE e.stato IN ('in_attesa','approvato')
              AND COALESCE(e.data_fine,e.data_inizio)>NOW()
            ORDER BY e.data_inizio,e.id
        `, qualityEnabled ? [COVER_QUALITY_VERSION] : []);

        res.set('Cache-Control','private, no-store');

        return res.json({
            success:true,
            data:rows
        });
    } catch(error){
        return next(error);
    }
});

    router.post('/catalogo/:id/pubblica', async (req,res,next)=>{
        const {id}=req.params;
        if(!idValido(id)) return res.status(400).json({message:'ID evento non valido.'});
        try {
            const {rows:[evento]}=await db.query(`
                UPDATE public.eventi SET stato='approvato'
                WHERE id=$1 AND stato='in_attesa' AND data_inizio>NOW()
                    AND NULLIF(TRIM(titolo),'') IS NOT NULL
                    AND NULLIF(TRIM(categoria),'') IS NOT NULL
                    AND NULLIF(TRIM(citta),'') IS NOT NULL
                    AND NULLIF(TRIM(luogo_nome),'') IS NOT NULL
                    AND (data_fine IS NULL OR data_fine>=data_inizio)
                RETURNING ${campi}
            `,[id]);
            if(evento) return res.json({success:true,data:evento});
            const {rows:[corrente]}=await db.query(`SELECT ${campi} FROM public.eventi WHERE id=$1`,[id]);
            if(corrente?.stato==='approvato') return res.json({success:true,data:corrente});
            if(!corrente) return res.status(404).json({message:'Evento non trovato.'});
            return res.status(409).json({message:'Per pubblicare servono una data futura, titolo, categoria, comune e sede validi.'});
        } catch(error){ return next(error); }
    });

    router.post('/catalogo/:id/copertina',async (req,res,next)=>{
        const {id}=req.params;
        const {copertinaAttesa,immagine,licenza,attribuzione,diritti_verificati}=req.body??{};
        if(!idValido(id)||!(copertinaAttesa===null||typeof copertinaAttesa==='string')){
            return res.status(400).json({message:'Evento o copertina corrente non validi.'});
        }
        try {
            const result=await salvaCopertina({eventIds:[id],immagine,licenza,attribuzione,diritti_verificati},{copertinaAttesa});
            return res.json({success:true,result});
        } catch(error){
            if([400,404,409,413].includes(error.status)) return res.status(error.status).json({message:error.message});
            return next(error);
        }
    });

    router.delete('/catalogo/:id/copertina',async (req,res,next)=>{
        const {id}=req.params;
        const {copertinaAttesa}=req.body??{};
        if(!idValido(id)||typeof copertinaAttesa!=='string'||!copertinaAttesa.trim()){
            return res.status(400).json({message:'Evento o copertina corrente non validi.'});
        }
        try {
            const {rows:[evento]}=await db.query(`
                UPDATE public.eventi SET immagine_url=NULL
                WHERE id=$1 AND stato IN ('in_attesa','approvato')
                  AND NULLIF(TRIM(immagine_url),'')=$2
                RETURNING ${campi}
            `,[id,copertinaAttesa.trim()]);
            if(evento) return res.json({success:true,data:evento});
            const {rows:[corrente]}=await db.query(`SELECT ${campi} FROM public.eventi WHERE id=$1`,[id]);
            if(!corrente) return res.status(404).json({message:'Evento non trovato.'});
            if(['in_attesa','approvato'].includes(corrente.stato)&&!corrente.immagine_url?.trim()){
                return res.json({success:true,data:corrente});
            }
            return res.status(409).json({message:'La copertina è cambiata. Aggiorna e riprova.'});
        } catch(error){return next(error);}
    });

    router.post('/catalogo/:id/copertina/cerca',async (req,res,next)=>{
        const {id}=req.params;
        if(!idValido(id)) return res.status(400).json({message:'ID evento non valido.'});
        try {
            const {rows:[evento]}=await db.query(`SELECT ${campi} FROM public.eventi WHERE id=$1`,[id]);
            if(!evento) return res.status(404).json({message:'Evento non trovato.'});
            if(evento.immagine_url?.trim()||!['in_attesa','approvato'].includes(evento.stato)){
                return res.status(409).json({message:'La ricerca è disponibile per eventi senza copertina.'});
            }
            const leggiCandidate=async()=> {
    const candidateDisponibili = (await db.query(`
                SELECT c.id,c.titolo_immagine,c.pagina_url,c.immagine_originale_url,
                    s.nome AS fonte,s.licenza,c.confidenza,
${process.env.EVENT_COVER_QUALITY_ENABLED === 'true' ? `
   c.quality_score,
c.technical_score,
c.aesthetic_score,
c.relevance_score,
c.provisional_score,
c.quality_coverage,
c.quality_status,
c.quality_version,
s.analisi_qualita_abilitata,
s.analisi_ai_abilitata,
    c.quality_metrics,
    c.quality_analyzed_at,
` : ''}
                       (c.note IS NOT DISTINCT FROM 'COPERTINA_TOUR') AS copertina_tour,
                       (c.note IS NOT DISTINCT FROM 'FOTO_ARTISTA') AS foto_artista,
                       (c.note IS NOT DISTINCT FROM 'FOTO_PRODUZIONE') AS foto_produzione,
                       (c.note IS NOT DISTINCT FROM 'MANIFESTO_RASSEGNA') AS manifesto_rassegna,
                       (COALESCE(s.download_abilitato,FALSE) AND s.verificato_il IS NOT NULL
                         AND NULLIF(TRIM(s.licenza),'') IS NOT NULL) AS fonte_autorizzata
                FROM public.event_image_candidates c
                LEFT JOIN public.event_image_sources s ON s.id=c.source_id
                WHERE c.evento_id=$1 AND c.stato IN ('pending','approved')
                ORDER BY fonte_autorizzata DESC,foto_artista ASC,copertina_tour ASC,manifesto_rassegna ASC,foto_produzione ASC,c.confidenza DESC NULLS LAST,c.id DESC LIMIT 20
        `,[id])).rows.filter(copertina=>
    copertinaSpecificaAndiamo(
        copertina.immagine_originale_url,
        copertina.pagina_url,
        evento
    )
);

if (
    process.env.EVENT_COVER_DUPLICATE_GUARD_ENABLED !== 'true'
) {
    return candidateDisponibili;
}

return Promise.all(
    candidateDisponibili.map(async copertina => {
        const reuse = await inspectCoverReuse(db, {
            eventoId: id,
            originalUrl: copertina.immagine_originale_url
        });

        return {
            ...copertina,
            duplicate_status: reuse.status,
            duplicate_related_events: reuse.relatedEvents,
            duplicate_different_titles: reuse.differentTitles,
            duplicate_blocked:
                reuse.blocked ||
                reuse.status === 'review_required'
        };
    })
);
};
            let candidate=await leggiCandidate();
            const pubblicazioneAbilitata=process.env.EVENT_IMAGE_REMOTE_PUBLISH_ENABLED==='true';
const candidataIdonea = copertina => {

    if (
        !copertina.fonte_autorizzata ||
        copertina.duplicate_blocked
    ) {
        return false;
    }

    if (
        process.env.EVENT_COVER_QUALITY_ENABLED
            !== 'true'
    ) {
        return true;
    }

    const quality = getCandidateQuality(
        copertina
    );

    return (
        quality.relevanceScore === null ||
        quality.relevanceScore >= 70
    );
};
const haImportabili=()=>candidate.some(candidataIdonea);
            let avviso=null;
            const pagine=new Map();
            const diagnosticaCopertine=[];
            const braveImagesV2=process.env.EVENT_COVER_ENGINE_V2_ENABLED==='true' &&
                process.env.EVENT_COVER_BRAVE_IMAGES_ENABLED==='true';
            let crediti=[];
            let fontiUfficiali=[];
            async function cercaPagine(originale,produzione=false,soloUfficiali=false) {
                const esito=await cercaEsterne(db,evento,{originale,produzione,crediti,ricercaMirata:req.body?.ricercaMirata===true,fontiUfficiali:soloUfficiali?fontiUfficiali:[]});
                if(originale){crediti=esito.crediti??[];fontiUfficiali=esito.fontiUfficiali??[];}
                for(const pagina of esito.pagine) {
                    const precedente=pagine.get(pagina.url);
                    if(!precedente||!['LOCANDINA_TROVATA','FOTO_PRODUZIONE_TROVATA','MANIFESTO_RASSEGNA_TROVATO','COPERTINA_TOUR_TROVATA','FOTO_ARTISTA_TROVATA'].includes(precedente.stato)) pagine.set(pagina.url,pagina);
                }
                diagnosticaCopertine.push(...(esito.diagnostica_copertine??[]));
                if(esito.avviso) avviso=esito.avviso;
                candidate=await leggiCandidate();
            }
            if(!haImportabili()){
                await Promise.all([cercaPagine(true),cercaRegionali(db,{eventId:id})]);
                candidate=await leggiCandidate();
            }
            if(!haImportabili()&&evento.stato==='approvato'){
                try {
                    const esito=await cercaSpettacoli({eventIds:[id],dryRun:false,limit:1});
                    if(esito.stats.errori||esito.stats.bloccati) avviso='La ricerca presso Puglia Culture non è stata completata.';
                } catch(error){
                    if(error.message==='Ricerca immagini gia in corso') return res.status(409).json({message:'Ricerca già in corso. Riprova tra poco.'});
                    if(error.message!=='Fonte non autorizzata alla ricerca') throw error;
                    avviso='La ricerca presso Puglia Culture è disabilitata per questa fonte.';
                }
                candidate=await leggiCandidate();
            }
            const haLocandina=()=>candidate.some(copertina=>candidataIdonea(copertina)&&!copertina.manifesto_rassegna&&!copertina.foto_produzione&&!copertina.copertina_tour&&!copertina.foto_artista);
            if(!haLocandina()&&fontiUfficiali.length) await cercaPagine(false,false,true);
            if(!haLocandina()&&(!braveImagesV2||!fontiUfficiali.length)) await cercaPagine(false);
            if(!haLocandina()&&!candidate.some(copertina=>candidataIdonea(copertina)&&copertina.foto_produzione)&&crediti.length>=2) await cercaPagine(false,true);
const qualityEnabled =
    process.env.EVENT_COVER_QUALITY_ENABLED === 'true';

if (qualityEnabled) {
    candidate = rankCoverCandidates(candidate);
}

const consigliata = qualityEnabled
    ? recommendCoverCandidate(candidate)
    : candidate.find(copertina =>
    candidataIdonea(copertina) &&
!copertina.foto_artista
    );
return res.json({success:true,candidate,avviso,pagine_web:[...pagine.values()],
                ...(braveImagesV2?{diagnostica_copertine:diagnosticaCopertine}:{}),
               candidata_consigliata_id:
    pubblicazioneAbilitata
        ? (consigliata?.id ?? null)
        : null,
                pubblicazione_abilitata:pubblicazioneAbilitata});
        } catch(error){return next(error);}
    });

}
