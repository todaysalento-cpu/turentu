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

export default router;
