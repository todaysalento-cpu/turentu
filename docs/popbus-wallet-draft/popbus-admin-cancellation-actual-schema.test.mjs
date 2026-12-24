import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import express from 'express';
import {createPopbusAdminCancellationRouter} from '../../routes/admin/popbus-admin-cancellation.routes.js';
import {initializePopbusWalletReadiness} from '../../services/payments/popbus-wallet-rollout.js';
import {claimPopbusWalletAttemptTx,completePopbusWalletAttemptTx,inspectPopbusWalletAttempt,closePopbusWalletAttemptTx} from '../../services/payments/popbus-wallet-attempt.service.js';
import {popbusHoldReference} from '../../services/payments/popbus-wallet-hold.service.js';
import {bindPopbusHoldPaymentTx} from '../../services/payments/popbus-wallet-settlement.service.js';
import {getWalletBalance} from '../../services/payments/wallet-balance.service.js';
import {beginPopbusAdminCancellation,reconcilePopbusAdminCancellation,getPopbusAdminCancellation} from '../../services/payments/popbus-admin-cancellation.service.js';

test('admin cancellation against actual sanitized schema, Stripe mocked only',{skip:process.env.TURENTU_ADMIN_CANCEL_ISOLATED_TEST!=='1'},async t=>{

const dbName='cancel_test_'+Date.now();
const controller=new pg.Client({host:'127.0.0.1',port:36544,user:'popbus_admin_test',database:'postgres',ssl:false,connectionTimeoutMillis:3000});await controller.connect();
try{const x=(await controller.query("SELECT current_user,inet_server_port() AS port,current_setting('data_directory') AS dir")).rows[0];assert.equal(x.current_user,'popbus_admin_test');assert.equal(x.port,36544);assert.equal(x.dir.replaceAll('\\\\','/').toLowerCase(),'d:/turentu/wallet-admin-cancel-isolated-pg-20261224');await controller.query('CREATE DATABASE '+dbName);}finally{await controller.end();}
 const pool=new pg.Pool({host:'127.0.0.1',port:36544,user:'popbus_admin_test',database:dbName,ssl:false,connectionTimeoutMillis:3000,max:5});
 const q=(...x)=>pool.query(...x);
 async function tx(fn){const c=await pool.connect();try{await c.query('BEGIN');const r=await fn(c);await c.query('COMMIT');return r}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}
 try{
  const check=(await q("SELECT current_user,current_database(),inet_server_port() AS port,current_setting('data_directory') AS dir,to_regclass('public.utente') AS existing_user")).rows[0];
  assert.equal(check.current_user,'popbus_admin_test');assert.equal(check.current_database,dbName);assert.equal(check.port,36544);assert.equal(check.dir.replaceAll('\\','/').toLowerCase(),'d:/turentu/wallet-admin-cancel-isolated-pg-20261224');assert.equal(check.existing_user,null);
  let sql=readFileSync('D:/TURENTU/wallet-popbus-schema-sanitized-20261224.sql','utf8');assert.doesNotMatch(sql,/^COPY |^CREATE USER MAPPING|^CREATE SERVER|^CREATE SUBSCRIPTION|^CREATE ROLE/im);assert.doesNotMatch(sql,/postgres(?:ql)?:\/\/[^\s'\"]+:[^\s'\"]+@|sk_(?:live|test)_[a-z0-9]{12,}|AKIA[A-Z0-9]{16}/i);
  for(const x of ['btree_gist','pgcrypto','postgis'])await q('CREATE EXTENSION '+x);
  sql=sql.replace(/^\\(?:un)?restrict .*$/gm,'').replace(/^CREATE SCHEMA public;$/m,'').replace(/^ALTER TABLE ONLY public\.[^\r\n]+ ALTER COLUMN [^\r\n]+ SET \(pg_attver=\d+\);\r?$/gm,'');
  await q(sql);await q('SET search_path TO public');
  for(const n of ['133_popbus_wallet_hold','134_popbus_wallet_attempt','135_popbus_wallet_settlement','136_popbus_wallet_cancel_queue','137_popbus_admin_cancellation'])await q(readFileSync(new URL('../../migrations/'+n+'.sql',import.meta.url),'utf8'));
  const insertUser=async role=>Number((await q("INSERT INTO utente(nome,email,tipo,password,ambiente_operativo) VALUES('Synthetic',$1,$2,'disabled','test') RETURNING id",[randomUUID()+'@example.invalid',role])).rows[0].id);
  const adminId=await insertUser('admin'), driver=await insertUser('autista'), user=await insertUser('cliente'), cardUser=await insertUser('cliente');
  await q("INSERT INTO transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,100,'test_credit',$2)",[user,randomUUID()]);
  const n1=Number((await q("INSERT INTO nodi_territoriali(nome,posizione) VALUES('Synthetic A',ST_Point(18,40,4326)) RETURNING id")).rows[0].id),n2=Number((await q("INSERT INTO nodi_territoriali(nome,posizione) VALUES('Synthetic B',ST_Point(18.1,40.1,4326)) RETURNING id")).rows[0].id);
  const f1=Number((await q("INSERT INTO pixel_fermate(nodo_territoriale_id,nome,posizione,attiva,verificata,livelli_catalogo) VALUES($1,'Synthetic stop A',ST_Point(18,40,4326),true,true,'{L2}') RETURNING id",[n1])).rows[0].id),f2=Number((await q("INSERT INTO pixel_fermate(nodo_territoriale_id,nome,posizione,attiva,verificata,livelli_catalogo) VALUES($1,'Synthetic stop B',ST_Point(18.1,40.1,4326),true,true,'{L2}') RETURNING id",[n2])).rows[0].id);
  await q("INSERT INTO popbus_direttrici_livello(livello,origine,destinazione,salita,discesa,fermata_salita,fermata_discesa,attiva) VALUES('L2',$1,$2,ST_Point(18,40,4326),ST_Point(18.1,40.1,4326),$3,$4,true)",[n1,n2,f1,f2]);
  const vehicle=Number((await q("INSERT INTO veicolo(driver_id,modello,posti_totali,ambiente_operativo) VALUES($1,'Synthetic vehicle',7,'test') RETURNING id",[driver])).rows[0].id);
  const now=new Date(Date.now()+24*3600000),deadline=new Date(now.getTime()-6*3600000);
  let rideSeq=0;const ride=async()=>Number((await q("INSERT INTO corse(veicolo_id,start_datetime,tipo_corsa,stato,posti_totali,posti_disponibili) VALUES($1,$2,'riempimento','prenotabile',7,7) RETURNING id",[vehicle,new Date(now.getTime()+rideSeq++*3600000)])).rows[0].id);
  const book=async(c,ride,user,price)=>Number((await c.query("INSERT INTO prenotazioni(corsa_id,cliente_id,posti_prenotati,posti_richiesti,prezzo_totale,prezzo_riempimento_concordato,start_offset,end_offset) VALUES($1,$2,1,1,$3,true,0,1000) RETURNING id",[ride,user,price])).rows[0].id);
  async function wallet(rideId){const key=randomUUID();return tx(async c=>{const a=await claimPopbusWalletAttemptTx(c,{userId:user,key,body:{prezzo:25,wallet_popbus_max:35,quote:'synthetic'}}),token=a.record.request_id;
   const r=await c.query(`INSERT INTO richieste_pop_bus(cliente_id,request_id,origine,destinazione,start_datetime,posti_richiesti,stato,classe,prezzo,payment_intent_id,scadenza_conferma_ore,conferma_entro,prezzo_massimo_autorizzato,stato_territoriale,territorio_snapshot,origine_nodo_territoriale_id,destinazione_nodo_territoriale_id,origine_fermata_id,destinazione_fermata_id) VALUES($1,$2,ST_Point(18,40,4326),ST_Point(18.1,40.1,4326),$3,1,'in_attesa','STANDARD',25,$4,6,$5,35,'validato','{"livello":"L2"}',$6,$7,$8,$9) RETURNING id`,[user,token,now,popbusHoldReference(token),deadline,n1,n2,f1,f2]);const id=Number(r.rows[0].id);await completePopbusWalletAttemptTx(c,{userId:user,key,requestId:id,requestToken:token});await c.query("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=$1",[id]);const bookingId=await book(c,rideId,user,27);const p=await bindPopbusHoldPaymentTx(c,{requestId:id,userId:user,bookingId,rideId,amountCents:2700});return {id,key,bookingId,paymentId:p.id};});}
  async function card(rideId){const ref='pi_synthetic_'+randomUUID().replaceAll('-',''),token=randomUUID();return tx(async c=>{
   const r=await c.query(`INSERT INTO richieste_pop_bus(cliente_id,request_id,origine,destinazione,start_datetime,posti_richiesti,stato,classe,prezzo,payment_intent_id,scadenza_conferma_ore,conferma_entro,prezzo_massimo_autorizzato,stato_territoriale,territorio_snapshot,origine_nodo_territoriale_id,destinazione_nodo_territoriale_id,origine_fermata_id,destinazione_fermata_id,corsa_id) VALUES($1,$2,ST_Point(18,40,4326),ST_Point(18.1,40.1,4326),$3,1,'convertita','STANDARD',20,$4,6,$5,25,'validato','{"livello":"L2"}',$6,$7,$8,$9,$10) RETURNING id`,[cardUser,token,now,ref,deadline,n1,n2,f1,f2,rideId]);
   const bookingId=await book(c,rideId,cardUser,22);const p=await c.query("INSERT INTO pagamenti(prenotazione_id,corsa_id,importo,stato,tipo_corsa,currency,stripe_payment_intent) VALUES($1,$2,22,'autorizzazione','riempimento','eur',$3) RETURNING id",[bookingId,rideId,ref]);return {id:Number(r.rows[0].id),ref,token,bookingId,paymentId:p.rows[0].id};});}
  const rid=await ride(),w=await wallet(rid),cardData=await card(rid),args={rideId:rid,adminId,reason:'Synthetic vehicle unavailable',allowNew:true};
  await t.test('reject unauthorized admin and disabled / missing reason; balance unchanged',async()=>{
   await assert.rejects(beginPopbusAdminCancellation(pool,{...args,adminId:driver}),/ADMIN_REQUIRED/);
   await assert.rejects(beginPopbusAdminCancellation(pool,{...args,allowNew:false}),/DISABLED/);
   await assert.rejects(beginPopbusAdminCancellation(pool,{...args,reason:''}),/REASON_REQUIRED/);
   assert.equal((await getWalletBalance(pool,user)).reservedCents,3500);
   await assert.rejects(tx(c=>closePopbusWalletAttemptTx(c,{userId:user,key:w.key,reason:'cancel'})),/CONFIRMED_CANCELLATION/);
  });
  await t.test('mixed cancellation atomic Wallet release, durable Stripe pending; no debit',async()=>{
   const r=await beginPopbusAdminCancellation(pool,args);assert.equal(r.stato,'rilascio_in_attesa');assert.equal(r.notifications.length,2);
   const b=await getWalletBalance(pool,user);assert.deepEqual([b.balanceCents,b.reservedCents,b.availableCents],[10000,0,10000]);
   assert.equal((await q('SELECT stato FROM corse WHERE id=$1',[rid])).rows[0].stato,'annullata');
   assert.equal((await q("SELECT count(*)::int n FROM transazioni_wallet WHERE tipo='CATTURA_RISERVA'")).rows[0].n,0);
   assert.equal((await inspectPopbusWalletAttempt(pool,{userId:user,key:w.key})).stato,'credito_rilasciato');
   const replay=await beginPopbusAdminCancellation(pool,{...args,allowNew:false});assert.equal(replay.replay,true);assert.equal(replay.notifications.length,0);
  });
  await t.test('no reopening or attaching requests/payments, no start or capture',async()=>{
   await assert.rejects(q("UPDATE corse SET stato='in_corso' WHERE id=$1",[rid]),/RIDE_TERMINAL/);
   await assert.rejects(q("UPDATE pagamenti SET stato='pagato' WHERE id=$1",[cardData.paymentId]),/CHILD_IMMUTABLE/);
   await assert.rejects(q("INSERT INTO prenotazioni(corsa_id,cliente_id,posti_prenotati,posti_richiesti,prezzo_totale) VALUES($1,$2,1,1,20)",[rid,cardUser]),/CHILD_IMMUTABLE/);
   await assert.rejects(q("INSERT INTO pagamenti(prenotazione_id,importo,stato,tipo_corsa) VALUES($1,22,'autorizzazione','riempimento')",[cardData.bookingId]),/CHILD_IMMUTABLE/);
  });
  let state='requires_capture',calls=0,fail=true;
  const pi=()=>({id:cardData.ref,status:state,livemode:false,currency:'eur',capture_method:'manual',amount:2500,amount_received:0,metadata:{tipo:'popbus',clienteId:String(cardUser),requestId:cardData.token}});
  const stripe={paymentIntents:{retrieve:async()=>pi(),cancel:async(_,__,o)=>{assert.equal(o.idempotencyKey,'turentu-popbus-admin-cancel-'+cardData.paymentId);calls++;state='canceled';if(fail){fail=false;throw Error('SIMULATED_LOST_RESPONSE')}return pi()}}};
  await t.test('bad provider identity never calls cancel',async()=>{const bad={paymentIntents:{retrieve:async()=>({...pi(),amount:999}),cancel:async()=>{throw Error('UNEXPECTED')}}};const r=await reconcilePopbusAdminCancellation(pool,{rideId:rid,adminId,stripe:bad,live:false});assert.equal(r.stato,'rilascio_in_attesa');assert.equal(r.issues[0].code,'POPBUS_CANCEL_STRIPE_IDENTITY');});
  await t.test('lost Stripe response persists safe pending; retry proves cancellation, no duplicate',async()=>{
   const r=await reconcilePopbusAdminCancellation(pool,{rideId:rid,adminId,stripe,live:false});assert.equal(r.stato,'rilascio_in_attesa');assert.equal(calls,1);
   const r2=await reconcilePopbusAdminCancellation(pool,{rideId:rid,adminId,stripe,live:false});assert.equal(r2.stato,'completato');assert.equal(calls,1);assert.equal(r2.notifications.length,1);
   const r3=await reconcilePopbusAdminCancellation(pool,{rideId:rid,adminId,stripe,live:false});assert.equal(r3.stato,'completato');assert.equal(calls,1);assert.equal(r3.notifications.length,0);
  });
  await t.test('no cancellation if start already won; no wallet release',async()=>{const r=await ride(),w2=await wallet(r);await q("UPDATE corse SET stato='in_corso' WHERE id=$1",[r]);await assert.rejects(beginPopbusAdminCancellation(pool,{...args,rideId:r}),/NOT_ELIGIBLE/);assert.equal((await getWalletBalance(pool,user)).reservedCents,3500);assert.equal(await getPopbusAdminCancellation(pool,{rideId:r,adminId}),null);});
  await t.test('Wallet creation fails closed without admin cancellation flag or migration trigger',async()=>{
   process.env.POPBUS_WALLET_ENABLED='true';delete process.env.POPBUS_ADMIN_CANCELLATION_ENABLED;assert.equal((await initializePopbusWalletReadiness(pool)).ready,false);
   process.env.POPBUS_ADMIN_CANCELLATION_ENABLED='true';assert.equal((await initializePopbusWalletReadiness(pool)).ready,true);
   await q('ALTER TABLE public.popbus_admin_cancel_payments DISABLE TRIGGER popbus_admin_cancel_job_coverage');assert.equal((await initializePopbusWalletReadiness(pool)).ready,false);
   await q('ALTER TABLE public.popbus_admin_cancel_payments ENABLE TRIGGER popbus_admin_cancel_job_coverage');assert.equal((await initializePopbusWalletReadiness(pool)).ready,true);
   delete process.env.POPBUS_WALLET_ENABLED;delete process.env.POPBUS_ADMIN_CANCELLATION_ENABLED;
  });
  await t.test('HTTP admin route: flag, role, DB admin verification and cancellation with Wallet only',async()=>{
   const r=await ride(),w3=await wallet(r);let enabled=false,delivery=0,invalidated=0;
   const app=express();app.use(express.json());app.use('/admin/corse',createPopbusAdminCancellationRouter({pool,
    authenticate:(req,res,next)=>{req.user={id:Number(req.headers['x-test-user']),role:req.headers['x-test-role']};next();},
    requireAdmin:(req,res,next)=>req.user.role==='admin'?next():res.sendStatus(403),newEnabled:()=>enabled,
    stripeFactory:()=>{throw Error('UNEXPECTED STRIPE')},deliver:async()=>{delivery++},removeRide:async()=>{invalidated++}}));
   const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
   const base='http://127.0.0.1:'+server.address().port+'/admin/corse/'+r;
   const send=(actor,role='admin')=>fetch(base+'/annulla-popbus',{method:'POST',headers:{'Content-Type':'application/json','x-test-user':String(actor),'x-test-role':role},body:JSON.stringify({motivo:'Synthetic NCC cancellation'})});
   try{
    assert.equal((await send(adminId)).status,503);enabled=true;
    assert.equal((await send(driver,'autista')).status,403);assert.equal((await send(driver,'admin')).status,403);
    const res=await send(adminId);assert.equal(res.status,200);assert.equal((await res.json()).stato,'completato');assert.equal(delivery,1);assert.equal(invalidated,1);
    const again=await send(adminId);assert.equal(again.status,200);assert.equal(delivery,1);assert.equal(invalidated,2);
    assert.equal((await inspectPopbusWalletAttempt(pool,{userId:user,key:w3.key})).stato,'credito_rilasciato');
    const status=await fetch(base+'/annullamento-popbus',{headers:{'x-test-user':String(adminId),'x-test-role':'admin'}});assert.equal(status.status,200);assert.equal((await status.json()).stato,'completato');
   }finally{await new Promise(resolve=>server.close(resolve))}
  });
  await t.test('concurrent start row lock rejects administrative cancellation without partial change',async()=>{
   const r=await ride(),w4=await wallet(r);const c=await pool.connect();try{await c.query('BEGIN');await c.query("UPDATE public.corse SET stato='in_corso' WHERE id=$1",[r]);
    await assert.rejects(beginPopbusAdminCancellation(pool,{...args,rideId:r}),/POPBUS_CANCEL_BUSY/);await c.query('COMMIT');
   }finally{await c.query('ROLLBACK').catch(()=>{});c.release()}
   assert.equal(await getPopbusAdminCancellation(pool,{rideId:r,adminId}),null);assert.equal((await inspectPopbusWalletAttempt(pool,{userId:user,key:w4.key})).stato,'credito_riservato');
  });
  await t.test('cancellation still releases Wallet when previously validated stop is withdrawn',async()=>{
   await q("INSERT INTO transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,100,'test_credit',$2)",[user,randomUUID()]);const r=await ride(),w5=await wallet(r);await q('UPDATE public.pixel_fermate SET attiva=false WHERE id=$1',[f1]);try{
    const result=await beginPopbusAdminCancellation(pool,{...args,rideId:r});assert.equal(result.stato,'completato');assert.equal((await inspectPopbusWalletAttempt(pool,{userId:user,key:w5.key})).stato,'credito_rilasciato');
   }finally{await q('UPDATE public.pixel_fermate SET attiva=true WHERE id=$1',[f1])}
  });
 }finally{await pool.end()}
});