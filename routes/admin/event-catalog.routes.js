import { pool } from '../../db/db.js';
import { publishManualEventImage } from '../../services/eventi/event-image-manual.service.js';

const campi = 'id, titolo, categoria, data_inizio, data_fine, luogo_nome, citta, stato, immagine_url';
const idValido = id => /^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= 2147483647;

export function registraGestioneEventi(router, { db=pool, salvaCopertina=publishManualEventImage }={}) {
    router.get('/catalogo', async (_req,res,next)=>{
        try {
            const {rows}=await db.query(`
                SELECT ${campi} FROM public.eventi
                WHERE stato IN ('in_attesa','approvato') AND COALESCE(data_fine,data_inizio)>NOW()
                ORDER BY data_inizio,id
            `);
            res.set('Cache-Control','private, no-store');
            return res.json({success:true,data:rows});
        } catch(error){ return next(error); }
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
}
