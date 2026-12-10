import {mountImageUpload} from './image-upload.js';
import {mountTodayPhotos} from './photos.js';
import {mountImportOrders} from './import-orders.js';
import {mountImport} from './import-data.js';
import {mountInsights} from './insights.js';
import {mountProduction} from './production.js';
import {mountStorefrontAdmin,mountStorefrontPublic} from './storefront.js';

import { mountOrders } from './orders.js';

import { mountCatalog } from './catalog.js';



import express from 'express';



import { randomUUID } from 'node:crypto';



import { z } from 'zod';



import { canManage, canManageMembers } from '../../services/today/permissions.js';



const nome = z.string().trim().min(1).max(160);



const azienda = z.object({nome}).strict();



const sede = z.object({nome, indirizzo:z.string().trim().min(1).max(500)}).strict();



const membro = z.object({utente_id:z.number().int().min(1).max(2147483647), ruolo:z.enum(['responsabile','collaboratore','produzione','consegne'])}).strict();



export function creaRouterToday({pool, authenticate}) {



 const r=express.Router();



 const wrap=fn=>(req,res,next)=>Promise.resolve().then(()=>fn(req,res,next)).catch(next);



 mountStorefrontPublic(r,{pool,wrap});

 r.use(authenticate);



 const access=permission=>wrap(async(req,res,next)=>{



  if(!z.uuid().safeParse(req.params.id).success) return res.status(400).json({error:'ID non valido'});



  const {rows}=await pool.query('SELECT ruolo FROM today.aziende_utenti WHERE azienda_id=$1 AND utente_id=$2',[req.params.id,req.user.id]);



  if(!rows.length || !permission(rows[0].ruolo)) return res.status(403).json({error:'Permesso negato'});



  next();



 });



 const read=access(()=>true), manage=access(canManage), owner=access(canManageMembers);



 r.get('/me',(req,res)=>res.json({id:req.user.id,nome:req.user.nome}));



 r.get('/aziende',wrap(async(req,res)=>res.json((await pool.query('SELECT a.*,m.ruolo FROM today.aziende a JOIN today.aziende_utenti m ON m.azienda_id=a.id WHERE m.utente_id=$1 ORDER BY a.nome LIMIT 200',[req.user.id])).rows)));



 r.post('/aziende',wrap(async(req,res)=>{



  const {nome}=azienda.parse(req.body); const id=randomUUID();



  const {rows}=await pool.query(`WITH a AS (INSERT INTO today.aziende(id,nome) VALUES($1,$2) RETURNING *), m AS (INSERT INTO today.aziende_utenti(azienda_id,utente_id,ruolo) SELECT id,$3,'titolare' FROM a RETURNING azienda_id) SELECT a.* FROM a JOIN m ON m.azienda_id=a.id`,[id,nome,req.user.id]);



  res.status(201).json(rows[0]);



 }));



 r.patch('/aziende/:id',manage,wrap(async(req,res)=>{



  const {nome}=azienda.parse(req.body);



  const {rows}=await pool.query('UPDATE today.aziende SET nome=$1 WHERE id=$2 AND EXISTS (SELECT 1 FROM today.aziende_utenti WHERE azienda_id=$2 AND utente_id=$3 AND ruolo IN (\'titolare\',\'responsabile\')) RETURNING *',[nome,req.params.id,req.user.id]);



  if(!rows.length)return res.sendStatus(403); res.json(rows[0]);



 }));



 r.get('/aziende/:id/punti-vendita',read,wrap(async(req,res)=>res.json((await pool.query('SELECT p.* FROM today.punti_vendita p JOIN today.aziende_utenti m ON m.azienda_id=p.azienda_id WHERE p.azienda_id=$1 AND m.utente_id=$2 ORDER BY p.nome LIMIT 200',[req.params.id,req.user.id])).rows)));



 r.post('/aziende/:id/punti-vendita',manage,wrap(async(req,res)=>{



  const s=sede.parse(req.body); const {rows}=await pool.query(`INSERT INTO today.punti_vendita(id,azienda_id,nome,indirizzo) SELECT $1,$2,$3,$4 WHERE EXISTS (SELECT 1 FROM today.aziende_utenti WHERE azienda_id=$2 AND utente_id=$5 AND ruolo IN ('titolare','responsabile')) RETURNING *`,[randomUUID(),req.params.id,s.nome,s.indirizzo,req.user.id]);



  if(!rows.length)return res.sendStatus(403);res.status(201).json(rows[0]);



 }));



 r.get('/aziende/:id/collaboratori',owner,wrap(async(req,res)=>res.json((await pool.query(`SELECT m.utente_id,m.ruolo FROM today.aziende_utenti m WHERE m.azienda_id=$1 AND EXISTS (SELECT 1 FROM today.aziende_utenti o WHERE o.azienda_id=$1 AND o.utente_id=$2 AND o.ruolo='titolare') LIMIT 200`,[req.params.id,req.user.id])).rows)));



  mountCatalog(r,{pool,wrap,read,manage});

  mountOrders(r,{pool,wrap,manage});

 mountStorefrontAdmin(r,{pool,wrap,manage});
 mountImageUpload(r,{pool,wrap,manage});
 mountTodayPhotos(r,{manage,wrap});
 mountProduction(r,{pool,wrap,access});
 mountInsights(r,{pool,wrap,manage});
 mountImport(r,{pool,manage,wrap});
  mountImportOrders(r,{pool,manage,wrap});



 // Membership writes intentionally deferred until invitation acceptance is implemented.



 r.use((err,req,res,next)=>{if(res.headersSent)return next(err);if(err.code==='23503'||err.code==='23505'||err.code==='23514')return res.status(409).json({error:'Riferimento o vincolo non valido'});if(err instanceof z.ZodError)return res.status(400).json({error:'Dati non validi'});console.error('[Today]',err.code||err.name);res.status(500).json({error:'Errore interno Today'});});



 return r;



}



