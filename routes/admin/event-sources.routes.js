import {pool} from '../../db/db.js';
import {candidatoImportabile,importaEventiFonte} from '../../services/eventi/event-tacco-di-bacco-import.service.js';
import { registraGestioneEventi } from './event-catalog.routes.js';
import express from 'express';
import {fonteAnteprimaDisponibile,leggiAnteprimaEventi} from '../../services/eventi/sources/event-preview-registry.js';

const router = express.Router();
registraGestioneEventi(router);
const cache = new Map();

router.get('/anteprima/:fonte',async (req,res)=>{
    const {fonte}=req.params;
    if(!fonteAnteprimaDisponibile(fonte)) return res.status(404).json({message:'Fonte non disponibile.'});
    res.set('Cache-Control','private, no-store');
    try {
        let richiesta=cache.get(fonte);
        if(!richiesta||richiesta.scadenza<Date.now()){
            richiesta={scadenza:Date.now()+300000,promessa:leggiAnteprimaEventi(fonte)};
            cache.set(fonte,richiesta);
        }
        const risultato=await richiesta.promessa;
        return res.json({...risultato,candidati:risultato.candidati.map(evento=>({
            ...evento,
            importabile:candidatoImportabile(evento)&&(fonte!=='tacco-di-bacco'||evento.esito==='CANDIDATO')
        }))});
    } catch (error) {
        cache.delete(fonte);
        console.error('Anteprima eventi fallita',fonte,error.message);
        return res.status(502).json({message:'La fonte non risponde o la programmazione non è leggibile. Riprova tra poco.'});
    }
});

router.post('/importa/:fonte',async (req,res,next)=>{
    const {fonte}=req.params;
    if(!fonteAnteprimaDisponibile(fonte)) return res.status(404).json({message:'Fonte non disponibile.'});
    const {refs,completamento}=req.body??{};
    if(!Array.isArray(refs)||!refs.length||refs.length>100||
        refs.some(ref=>typeof ref!=='string'||!ref.length||ref.length>2048)||
        (completamento!==undefined&&(refs.length!==1||!completamento||
            typeof completamento!=='object'||Array.isArray(completamento)))){
        return res.status(400).json({message:'Selezione degli eventi non valida.'});
    }
    const richiesta=cache.get(fonte);
    if(!richiesta||richiesta.scadenza<Date.now()){
        return res.status(409).json({message:'Aggiorna l’anteprima prima di importare.'});
    }
    let db;
    try {
        const anteprima=await richiesta.promessa;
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
        const esito=await importaEventiFonte(db,{candidati},fonte,{applica:true});
        res.set('Cache-Control','private, no-store');
        return res.json({success:true,...esito});
    } catch(error) {
        return next(error);
    } finally {
        db?.release();
    }
});

export default router;
