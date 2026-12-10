import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {productionRoles,deliveryRoles,canTransition,deliveryState} from '../../services/today/production-policy.js';
const range=z.object({dal:z.iso.date(),al:z.iso.date(),sede_id:z.uuid().optional()}).strict().refine(d=>Date.parse(d.al)>=Date.parse(d.dal)&&Date.parse(d.al)-Date.parse(d.dal)<=31*86400000);
const state=z.object({stato:z.enum(['confermato','in_produzione','pronto','in_consegna','completato','annullato'])}).strict();
export function mountProduction(r,{pool,wrap,access}){
 const base='/aziende/:id';
 const readProduction=access(role=>productionRoles.includes(role));
 const readDelivery=access(role=>deliveryRoles.includes(role));
 const change=access(role=>[...productionRoles,...deliveryRoles].includes(role));
 const params=(req,roles)=>{const d=range.parse(req.query);return [req.params.id,req.user.id,d.dal,d.al,d.sede_id||null,roles];};
 const filter=`o.azienda_id=$1 AND o.consegna_il >= ($3::date::timestamp AT TIME ZONE 'Europe/Rome') AND o.consegna_il < (($4::date+1)::timestamp AT TIME ZONE 'Europe/Rome') AND ($5::uuid IS NULL OR o.punto_vendita_id=$5) AND EXISTS(SELECT 1 FROM today.aziende_utenti m WHERE m.azienda_id=$1 AND m.utente_id=$2 AND m.ruolo=ANY($6::text[]))`;
 r.get(base+'/produzione',readProduction,wrap(async(req,res)=>{
 const {rows}=await pool.query(`SELECT (o.consegna_il AT TIME ZONE 'Europe/Rome')::date::text AS giorno,o.punto_vendita_id,l.variante_id,l.prodotto_nome,l.variante_nome,l.unita,SUM(l.quantita) AS richiesta,COALESCE(SUM(l.quantita) FILTER(WHERE o.stato IN ('confermato','in_produzione')),0) AS da_preparare,COALESCE(SUM(l.quantita) FILTER(WHERE o.stato='ricevuto'),0) AS da_confermare,COALESCE(SUM(l.quantita) FILTER(WHERE o.stato IN ('pronto','in_consegna','completato')),0) AS pronta_o_evasa FROM today.ordini o JOIN today.ordini_righe l ON l.azienda_id=o.azienda_id AND l.ordine_id=o.id WHERE ${filter} AND o.stato<>'annullato' GROUP BY 1,2,3,4,5,6 ORDER BY 1,2,4,5`,params(req,productionRoles));res.json(rows);
 }));
 r.get(base+'/consegne',readDelivery,wrap(async(req,res)=>{
 const {rows}=await pool.query(`SELECT o.id,o.numero,o.punto_vendita_id,o.modalita,o.consegna_il,o.stato,o.stato_consegna,o.indirizzo,c.nome AS cliente,c.telefono FROM today.ordini o JOIN today.clienti c ON c.azienda_id=o.azienda_id AND c.id=o.cliente_id WHERE ${filter} AND o.stato<>'annullato' ORDER BY o.consegna_il,o.numero`,params(req,deliveryRoles));res.json(rows);
 }));
 r.patch(base+'/ordini/:ordineId/stato',change,wrap(async(req,res)=>{
 const id=z.uuid().parse(req.params.ordineId),{stato}=state.parse(req.body),a=req.params.id,u=req.user.id;
 const c=await pool.connect();try{await c.query('BEGIN');
 const m=(await c.query('SELECT ruolo FROM today.aziende_utenti WHERE azienda_id=$1 AND utente_id=$2 FOR SHARE',[a,u])).rows[0];
 const o=(await c.query('SELECT * FROM today.ordini WHERE azienda_id=$1 AND id=$2 FOR UPDATE',[a,id])).rows[0];
 if(!m||!o){await c.query('ROLLBACK');return res.sendStatus(404);}
 const paid=(await c.query('SELECT EXISTS(SELECT 1 FROM today.ordini_pagamenti WHERE azienda_id=$1 AND ordine_id=$2) AS paid',[a,id])).rows[0].paid;
 if(!canTransition(m.ruolo,o.stato,stato,o.modalita,paid)){await c.query('ROLLBACK');return res.status(409).json({error:'Transizione non consentita'});}
 const result=(await c.query('UPDATE today.ordini SET stato=$3,stato_consegna=$4 WHERE azienda_id=$1 AND id=$2 RETURNING id,numero,stato,stato_consegna',[a,id,stato,deliveryState(stato)])).rows[0];
 await c.query('INSERT INTO today.ordini_storico(id,azienda_id,ordine_id,evento,utente_id) VALUES($1,$2,$3,$4,$5)',[randomUUID(),a,id,`stato:${o.stato}->${stato}`,u]);await c.query('COMMIT');res.json(result);
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }));
}
