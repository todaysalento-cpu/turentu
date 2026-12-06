import {pool} from '../../db/db.js';
import {importaTaccoDiBacco} from '../../services/eventi/event-tacco-di-bacco-import.service.js';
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
        return res.json(risultato);
    } catch (error) {
        cache.delete(fonte);
        console.error('Anteprima eventi fallita',fonte,error.message);
        return res.status(502).json({message:'La fonte non risponde o la programmazione non è leggibile. Riprova tra poco.'});
    }
});

router.post('/importa/tacco-di-bacco',async (req,res,next)=>{
    const refs=req.body?.refs;
    if(!Array.isArray(refs)||!refs.length||refs.length>100||
        refs.some(ref=>typeof ref!=='string'||!/^evento:\d+:\d{4}-\d{2}-\d{2}$/.test(ref))){
        return res.status(400).json({message:'Selezione degli eventi non valida.'});
    }
    const richiesta=cache.get('tacco-di-bacco');
    if(!richiesta||richiesta.scadenza<Date.now()){
        return res.status(409).json({message:'Aggiorna l’anteprima prima di importare.'});
    }
    let db;
    try {
        const anteprima=await richiesta.promessa;
        const selezione=new Set(refs);
        const candidati=anteprima.candidati.filter(evento=>selezione.has(evento.ref)&&evento.esito==='CANDIDATO');
        if(candidati.length!==selezione.size){
            return res.status(409).json({message:'La selezione è cambiata. Aggiorna l’anteprima e riprova.'});
        }
        db=await pool.connect();
        const esito=await importaTaccoDiBacco(db,{...anteprima,candidati,schede_da_verificare:[]},{applica:true});
        res.set('Cache-Control','private, no-store');
        return res.json({success:true,...esito});
    } catch(error) {
        return next(error);
    } finally {
        db?.release();
    }
});

export default router;
