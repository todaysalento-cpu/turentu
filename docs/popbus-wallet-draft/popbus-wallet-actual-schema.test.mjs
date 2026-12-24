import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {claimPopbusWalletAttemptTx,completePopbusWalletAttemptTx,closePopbusWalletAttemptTx,inspectPopbusWalletAttempt} from '../../services/payments/popbus-wallet-attempt.service.js';
import {popbusHoldReference} from '../../services/payments/popbus-wallet-hold.service.js';
import {initializePopbusWalletReadiness,popbusWalletReady} from '../../services/payments/popbus-wallet-rollout.js';
import {getWalletBalance} from '../../services/payments/wallet-balance.service.js';
import {inspectPopbusHoldAuthorizationTx,bindPopbusHoldPaymentTx,capturePopbusHoldAtEndTx} from '../../services/payments/popbus-wallet-settlement.service.js';

// Schema dump must be obtained separately with schema-only, no ownership/ACL/data.
// This test never connects anywhere but the verified new localhost test cluster.
test('sanitized baseline restore and Wallet migrations/settlement', {skip:process.env.TURENTU_ISOLATED_SCHEMA_TEST!=='1'}, async t=>{
 const c=new pg.Client({host:'127.0.0.1',port:36543,database:'postgres',user:'popbus_test',ssl:false,connectionTimeoutMillis:3000});await c.connect();
 const q=(...x)=>c.query(...x);
 async function tx(fn){await q('BEGIN');try{const r=await fn();await q('COMMIT');return r}catch(e){await q('ROLLBACK');throw e}}
 try{
  const check=(await q("SELECT current_user,current_database(),inet_server_port() AS port,current_setting('data_directory') AS dir,to_regclass('public.utente') AS existing_user")).rows[0];assert.equal(check.current_user,'popbus_test');assert.equal(check.current_database,'postgres');assert.equal(check.port,36543);assert.equal(check.dir.replaceAll('\\','/').toLowerCase(),'d:/turentu/wallet-popbus-isolated-pg-20261224');assert.equal(check.existing_user,null);
  let sql=readFileSync('D:/TURENTU/wallet-popbus-schema-sanitized-20261224.sql','utf8');assert.doesNotMatch(sql,/^COPY |^CREATE USER MAPPING|^CREATE SERVER|^CREATE SUBSCRIPTION|^CREATE ROLE/im);assert.doesNotMatch(sql,/postgres(?:ql)?:\/\/[^\s'\"]+:[^\s'\"]+@|sk_(?:live|test)_[a-z0-9]{12,}|AKIA[A-Z0-9]{16}/i);
  for(const x of ['btree_gist','pgcrypto','postgis'])await q('CREATE EXTENSION '+x);
  // psql meta commands and default public schema are not applicable to pg.Client.
  // The local PG 18.1 does not implement cloud PG 18.7 internal pg_attver column options.
  sql=sql.replace(/^\\(?:un)?restrict .*$/gm,'').replace(/^CREATE SCHEMA public;$/m,'').replace(/^ALTER TABLE ONLY public\.[^\r\n]+ ALTER COLUMN [^\r\n]+ SET \(pg_attver=\d+\);\r?$/gm,'');
  await q(sql);assert.equal((await q("SELECT to_regclass('public.wallet_ricariche') IS NOT NULL AND to_regclass('public.booking_attempt_cancellations') IS NOT NULL AND to_regclass('public.booking_idempotency') IS NOT NULL AND to_regclass('public.popbus_wallet_hold') IS NULL AS baseline_ok")).rows[0].baseline_ok,true);
  process.env.POPBUS_WALLET_ENABLED='true';process.env.POPBUS_ADMIN_CANCELLATION_ENABLED='true';
  assert.equal((await initializePopbusWalletReadiness(c)).reason,'schema_incomplete');assert.equal(popbusWalletReady(),false);
  for(const n of ['133_popbus_wallet_hold','134_popbus_wallet_attempt','135_popbus_wallet_settlement','136_popbus_wallet_cancel_queue','137_popbus_admin_cancellation'])await q(readFileSync(new URL('../../migrations/'+n+'.sql',import.meta.url),'utf8'));
  await t.test('server readiness verifies installed 133-136 and rejects a disabled guard',async()=>{
   assert.equal((await initializePopbusWalletReadiness(c)).ready,true);assert.equal(popbusWalletReady(),true);
   await q('ALTER TABLE public.richieste_pop_bus DISABLE TRIGGER popbus_hold_cancel_conversion');
   assert.equal((await initializePopbusWalletReadiness(c)).reason,'schema_incomplete');assert.equal(popbusWalletReady(),false);
   await q('ALTER TABLE public.richieste_pop_bus ENABLE TRIGGER popbus_hold_cancel_conversion');assert.equal((await initializePopbusWalletReadiness(c)).ready,true);
   delete process.env.POPBUS_WALLET_ENABLED;delete process.env.POPBUS_ADMIN_CANCELLATION_ENABLED;assert.equal(popbusWalletReady(),false);
  });
  await q('SET search_path TO public');
  const now=new Date(Date.now()+24*3600000),deadline=new Date(now.getTime()-6*3600000);
  const user=Number((await q("INSERT INTO utente(nome,email,tipo,password,ambiente_operativo) VALUES('Synthetic passenger',$1,'cliente','disabled','test') RETURNING id",[randomUUID()+'@example.invalid'])).rows[0].id);
  const driver=Number((await q("INSERT INTO utente(nome,email,tipo,password,ambiente_operativo) VALUES('Synthetic driver',$1,'autista','disabled','test') RETURNING id",[randomUUID()+'@example.invalid'])).rows[0].id);
  await q("INSERT INTO transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,100,'test_credit',$2)",[user,randomUUID()]);
  async function hold(key,valid=false,nodes=[]){return tx(async()=>{const body={prezzo:25,wallet_popbus_max:35,quote:'synthetic'};const a=await claimPopbusWalletAttemptTx(c,{userId:user,key,body}),token=a.record.request_id;
    const r=await q(`INSERT INTO richieste_pop_bus(cliente_id,request_id,origine,destinazione,start_datetime,posti_richiesti,stato,classe,prezzo,payment_intent_id,scadenza_conferma_ore,conferma_entro,prezzo_massimo_autorizzato,stato_territoriale,territorio_snapshot,origine_nodo_territoriale_id,destinazione_nodo_territoriale_id,origine_fermata_id,destinazione_fermata_id) VALUES($1,$2,ST_Point(18,40,4326),ST_Point(18.1,40.1,4326),$3,1,'in_attesa','STANDARD',25,$4,6,$5,35,$6,'{"livello":"L2"}',$7,$8,$9,$10) RETURNING id`,[user,token,now,popbusHoldReference(token),deadline,valid?'validato':'provvisorio',...(nodes.length?nodes:[null,null,null,null])]);
    const id=Number(r.rows[0].id);await completePopbusWalletAttemptTx(c,{userId:user,key,requestId:id,requestToken:token});return id;});}
  await t.test('provisional hold and cancellation against real restored schema',async()=>{const k=randomUUID();await hold(k);assert.equal((await getWalletBalance(c,user)).availableCents,6500);await tx(()=>closePopbusWalletAttemptTx(c,{userId:user,key:k,reason:'cancel'}));assert.equal((await getWalletBalance(c,user)).availableCents,10000);});
  await t.test('operational L2, final price below ceiling, conversion cancellation blocked, partial capture',async()=>{
    const n1=Number((await q("INSERT INTO nodi_territoriali(nome,posizione) VALUES('Synthetic A',ST_Point(18,40,4326)) RETURNING id")).rows[0].id),n2=Number((await q("INSERT INTO nodi_territoriali(nome,posizione) VALUES('Synthetic B',ST_Point(18.1,40.1,4326)) RETURNING id")).rows[0].id);
    const f1=Number((await q("INSERT INTO pixel_fermate(nodo_territoriale_id,nome,posizione,attiva,verificata,livelli_catalogo) VALUES($1,'Synthetic stop A',ST_Point(18,40,4326),true,true,'{L2}') RETURNING id",[n1])).rows[0].id),f2=Number((await q("INSERT INTO pixel_fermate(nodo_territoriale_id,nome,posizione,attiva,verificata,livelli_catalogo) VALUES($1,'Synthetic stop B',ST_Point(18.1,40.1,4326),true,true,'{L2}') RETURNING id",[n2])).rows[0].id);
    await q("INSERT INTO popbus_direttrici_livello(livello,origine,destinazione,salita,discesa,fermata_salita,fermata_discesa,attiva) VALUES('L2',$1,$2,ST_Point(18,40,4326),ST_Point(18.1,40.1,4326),$3,$4,true)",[n1,n2,f1,f2]);
    const k=randomUUID(),id=await hold(k,true,[n1,n2,f1,f2]);assert.equal((await q('SELECT public.popbus_punti_operativi(r) ok FROM richieste_pop_bus r WHERE id=$1',[id])).rows[0].ok,true);
    const vehicle=Number((await q("INSERT INTO veicolo(driver_id,modello,posti_totali,ambiente_operativo) VALUES($1,'Synthetic vehicle',7,'test') RETURNING id",[driver])).rows[0].id);
    const ride=Number((await q("INSERT INTO corse(veicolo_id,start_datetime,tipo_corsa,stato,posti_totali,posti_disponibili) VALUES($1,$2,'riempimento','prenotabile',7,7) RETURNING id",[vehicle,now])).rows[0].id);
    const booking=Number((await q("INSERT INTO prenotazioni(corsa_id,cliente_id,posti_prenotati,posti_richiesti,prezzo_totale,prezzo_riempimento_concordato,start_offset,end_offset) VALUES($1,$2,1,1,27,true,0,1000) RETURNING id",[ride,user])).rows[0].id);
    const pay=await tx(async()=>{await q("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=$1",[id]);await inspectPopbusHoldAuthorizationTx(c,{requestId:id,userId:user,amountCents:2700});return bindPopbusHoldPaymentTx(c,{requestId:id,userId:user,bookingId:booking,rideId:ride,amountCents:2700})});
    await assert.rejects(tx(()=>closePopbusWalletAttemptTx(c,{userId:user,key:k,reason:'cancel'})),/CONFIRMED_CANCELLATION/);assert.equal((await getWalletBalance(c,user)).reservedCents,3500);
    await tx(async()=>{await q("UPDATE corse SET stato='completata' WHERE id=$1",[ride]);await capturePopbusHoldAtEndTx(c,{paymentId:pay.id,rideId:ride});});const balance=await getWalletBalance(c,user);assert.equal(balance.balanceCents,7300);assert.equal(balance.reservedCents,0);const status=await inspectPopbusWalletAttempt(c,{userId:user,key:k});assert.equal(status.importoAddebitatoCents,2700);assert.equal(status.importoCents,3500);
  });
 }finally{await c.end();}
});
