import {operationalMode} from '../services/payments/wallet-extended-mode.service.js';
import {walletOperationalTestEnabled} from '../services/payments/wallet-extended-operational.service.js';
import express from "express";
import { pool } from "../db/db.js";
import { authMiddleware } from "../middleware/auth.js";

const router = express.Router();

/**
 * GET /api/pagamenti/autista
 */
router.get("/autista", authMiddleware, async (req, res) => {
  try {
    const autistaId = req.user.id;
    const { status } = req.query;

    const values = [autistaId];
    let idx = 2;

    let query = `
      SELECT 
        p.id,
        p.importo,
        p.stato,
        p.currency,
        p.commissione,
        p.guadagno_autista,
        p.updated_at,
        p.tipo_corsa,
        p.corsa_id,

        c.start_datetime,
        c.origine_address,
        c.destinazione_address,

        v.id AS veicolo_id,
        v.driver_id

      FROM pagamenti p
      INNER JOIN corse c ON c.id = p.corsa_id
      INNER JOIN veicolo v ON v.id = c.veicolo_id
      WHERE v.driver_id = $1
    `;

    if (status && status !== "tutti") {
      query += ` AND p.stato = $${idx}`;
      values.push(status);
      idx++;
    }

    query += ` ORDER BY p.updated_at DESC`;

    const result = await pool.query(query, values);
    let rows=result.rows;
    if(operationalMode()==='LIVE'){
      const [account,comp]=await Promise.all([!status||status==='tutti'||status==='pagato'?pool.query('SELECT * FROM public.wallet_extended_contabilita_live WHERE operatore_id=$1',[autistaId]):{rows:[]},!status||status==='tutti'||status==='in_attesa'?pool.query("SELECT * FROM public.wallet_extended_compensazioni_live WHERE operatore_id=$1 AND stato_compensazione='dovuta'",[autistaId]):{rows:[]}]);
      rows=[...rows,...account.rows.map(a=>({id:'wallet-ext:'+a.checkout_id+':'+a.ar_tratta,corsa_id:a.corsa_id,importo:Number(a.importo_cents)/100,commissione:Number(a.commissione_cents)/100,guadagno_autista:Number(a.autista_cents)/100,stato:'pagato',status:'pagato',metodo:'Wallet',currency:'eur',updated_at:a.contabilizzato_il,data:a.contabilizzato_il,tipo_corsa:a.tipo})),...comp.rows.map(a=>({id:'wallet-comp:'+a.booking_id,corsa_id:a.corsa_id,importo:Number(a.dovuto_cents)/100,guadagno_autista:Number(a.dovuto_cents)/100,stato:'in_attesa',status:'in_attesa',metodo:'Compensazione Turentu',currency:'eur',updated_at:a.created_at,data:a.created_at}))];
    }
    res.json({
      success: true,
      count: rows.length,
      data: rows,
    });

  } catch (err) {
    console.error("❌ Errore pagamenti autista:", err);

    res.status(500).json({
      success: false,
      error: "Errore server pagamenti",
    });
  }
});

router.get('/autista/wallet-extended-test',authMiddleware,async(req,res)=>{
 if(!walletOperationalTestEnabled())return res.sendStatus(404);
 try{const r=await pool.query('SELECT * FROM public.wallet_extended_contabilita WHERE operatore_id=$1 ORDER BY contabilizzato_il DESC LIMIT 100',[req.user.id]);return res.json({mode:'TEST',data:r.rows});}catch(e){return res.status(503).json({error:'Contabilita Wallet TEST da verificare'});}
});
router.get('/autista/wallet-extended-live',authMiddleware,async(req,res)=>{
 if(operationalMode()!=='LIVE')return res.sendStatus(404);
 try{const [account,compensation]=await Promise.all([pool.query('SELECT * FROM public.wallet_extended_contabilita_live WHERE operatore_id=$1 ORDER BY contabilizzato_il DESC LIMIT 100',[req.user.id]),pool.query('SELECT * FROM public.wallet_extended_compensazioni_live WHERE operatore_id=$1 ORDER BY created_at DESC LIMIT 100',[req.user.id])]);return res.json({mode:'LIVE',data:account.rows,compensazioni:compensation.rows});}catch(e){return res.status(503).json({error:'Contabilita Wallet LIVE da verificare'});}
});
export default router;