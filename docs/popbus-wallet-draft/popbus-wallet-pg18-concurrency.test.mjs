import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { readFileSync,readdirSync } from 'node:fs';
import {randomUUID} from 'node:crypto';
import {claimPopbusWalletAttemptTx,completePopbusWalletAttemptTx,closePopbusWalletAttemptTx} from '../../services/payments/popbus-wallet-attempt.service.js';
import {popbusHoldReference} from '../../services/payments/popbus-wallet-hold.service.js';
import {getWalletBalance} from '../../services/payments/wallet-balance.service.js';
import {inspectPopbusHoldAuthorizationTx,bindPopbusHoldPaymentTx,inspectPopbusHoldAtEndTx,capturePopbusHoldAtEndTx} from '../../services/payments/popbus-wallet-settlement.service.js';
import {contabilizzaPagamento} from '../../services/payments/contabilizzazione.service.js';

// Never accepts a DATABASE_URL. Only a fresh disposable PostgreSQL cluster at this exact path/port.
test('isolated PostgreSQL 18 multi-session PopBus wallet race tests', {skip: process.env.TURENTU_ISOLATED_WALLET_TEST!=='1'},async t=>{
 const pool=new pg.Pool({host:'127.0.0.1',port:36543,database:'postgres',user:'popbus_test',ssl:false,max:6,connectionTimeoutMillis:3000});
 const a=await pool.connect(),b=await pool.connect();
 const delay=ms=>new Promise(r=>setTimeout(r,ms));
 async function tx(c,fn){await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');try{await c.query("SET LOCAL lock_timeout='3000ms'");const out=await fn();await c.query('COMMIT');return out;}catch(e){await c.query('ROLLBACK');throw e;}}
 async function hold(c,{key,id,base=25,cap=35}){const body={quote:'l2',prezzo:base,wallet_popbus_max:cap};const x=await claimPopbusWalletAttemptTx(c,{userId:1,key,body});if(x.replay)return x;const token=x.record.request_id;
   await c.query(`INSERT INTO richieste_pop_bus(id,cliente_id,request_id,prezzo,prezzo_massimo_autorizzato,payment_intent_id,conferma_entro,stato,stato_territoriale,ar_vincolata,territorio_snapshot) VALUES($1,1,$2,$3,$4,$5,now()+interval '1 hour','in_attesa','validato',false,'{"livello":"L2"}')`,[id,token,base,cap,popbusHoldReference(token)]);
   return completePopbusWalletAttemptTx(c,{userId:1,key,requestId:id,requestToken:token});}
 try {
   const check=(await a.query('SELECT current_user, current_database(),inet_server_port() AS port,current_setting(\'data_directory\') AS dir')).rows[0];
   assert.equal(check.current_user,'popbus_test');assert.equal(check.current_database,'postgres');assert.equal(check.port,36543);assert.equal(check.dir.replaceAll('\\','/').toLowerCase(),'d:/turentu/wallet-popbus-isolated-pg-20261224');
   const fixture=readFileSync(new URL('./popbus-wallet-settlement.test.mjs',import.meta.url),'utf8').match(/await db\.exec\(`(CREATE TABLE utente[\s\S]+?)`\);/)[1];
   await a.query(fixture);
   for(const n of readdirSync(new URL('../../migrations/',import.meta.url)).filter(n=>/^(11[3-9]|12[0-9]|13[0-2])_.*\.sql$/.test(n)).sort())await a.query(readFileSync(new URL('../../migrations/'+n,import.meta.url),'utf8'));
   for(const n of ['133_popbus_wallet_hold','134_popbus_wallet_attempt','135_popbus_wallet_settlement','136_popbus_wallet_cancel_queue'])await a.query(readFileSync(new URL('../../migrations/'+n+'.sql',import.meta.url),'utf8'));
   const k1=randomUUID(),k2=randomUUID(),k3=randomUUID();
   await t.test('same idempotency key overlapping two sessions creates one hold',async()=>{
      await a.query('BEGIN');await hold(a,{key:k1,id:1});
      let settled=false;const other=tx(b,()=>hold(b,{key:k1,id:9})).finally(()=>{settled=true});await delay(100);assert.equal(settled,false);await a.query('COMMIT');assert.equal((await other).replay,true);
      assert.equal((await getWalletBalance(a,1)).reservedCents,3500);assert.equal(Number((await a.query('SELECT count(*) n FROM popbus_wallet_hold')).rows[0].n),1);
   });
   await t.test('competing ceilings exceed actual available balance; second rolls back',async()=>{
      await a.query('BEGIN');await hold(a,{key:k2,id:2,base:30,cap:60});
      const other=tx(b,()=>hold(b,{key:k3,id:3,base:30,cap:60}));const rejected=assert.rejects(other,/WALLET_INSUFFICIENT_FUNDS/);await delay(100);await a.query('COMMIT');await rejected;
      assert.equal((await getWalletBalance(a,1)).reservedCents,9500);assert.equal((await getWalletBalance(a,1)).availableCents,500);assert.equal(Number((await a.query('SELECT count(*) n FROM richieste_pop_bus WHERE id=3')).rows[0].n),0);
      await tx(a,()=>closePopbusWalletAttemptTx(a,{userId:1,key:k2,reason:'cancel'}));
   });
   await t.test('offer acceptance racing customer cancellation; no release after conversion',async()=>{
      await a.query('BEGIN');await a.query('SELECT pg_advisory_xact_lock(734021,1)');await a.query("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=1");
      await inspectPopbusHoldAuthorizationTx(a,{requestId:1,userId:1,amountCents:2500});
      await assert.rejects(tx(b,()=>closePopbusWalletAttemptTx(b,{userId:1,key:k1,reason:'cancel'})),/OFFER_BUSY/);
      await bindPopbusHoldPaymentTx(a,{requestId:1,userId:1,bookingId:10,rideId:10,amountCents:2500});await a.query('COMMIT');
      await assert.rejects(tx(b,()=>closePopbusWalletAttemptTx(b,{userId:1,key:k1,reason:'cancel'})),/CONFIRMED_CANCELLATION/);assert.equal((await getWalletBalance(a,1)).reservedCents,3500);
   });
   await t.test('two concurrent real end handlers, mixed Stripe mock and Wallet',async()=>{
      await a.query('INSERT INTO prenotazioni(id,cliente_id,corsa_id,prezzo_totale,prezzo_riempimento_concordato) VALUES(12,2,10,20,true)');await a.query("INSERT INTO pagamenti(prenotazione_id,corsa_id,importo,stato,tipo_corsa,currency,stripe_payment_intent) VALUES(12,10,20,'autorizzazione','riempimento','eur','pi_mixed_test')");
      let state='requires_capture',count=0,entered;
      const captureEntered=new Promise(r=>entered=r);
      const Stripe=class{paymentIntents={retrieve(ref){assert.equal(ref,'pi_mixed_test');return {id:ref,currency:'eur',amount:2000,amount_capturable:2000,amount_received:state==='succeeded'?2000:0,status:state};},async capture(ref,params){assert.equal(ref,'pi_mixed_test');assert.equal(params.amount_to_capture,2000);count++;entered();await delay(300);state='succeeded';return {status:'succeeded',amount_received:2000};}}};
      const source=readFileSync(new URL('../../services/corsa/corse.service.js',import.meta.url),'utf8').replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'').replace(/export (async )?function /g,(_,a)=>a?'async function ':'function ');
      const noop=()=>{};const deps={pool,Stripe,inspectPopbusHoldAtEndTx,capturePopbusHoldAtEndTx,contabilizzaPagamento,lockCommercialVehicle:async()=>({allowed:true}),removeCorsa:noop,console:{log:noop,error:noop,info:noop}};
      const toggle=new Function(...Object.keys(deps),source+'\nreturn toggleCorsa;')(...Object.values(deps));
      assert.equal((await toggle(10,'start',8)).stato,'in_corso');const p=toggle(10,'end',8);await captureEntered;const p2=toggle(10,'end',8);const results=await Promise.allSettled([p,p2]);assert.equal(results[0].status,'fulfilled');assert.equal(count,1);assert.equal((await getWalletBalance(a,1)).balanceCents,7500);assert.equal((await getWalletBalance(a,1)).reservedCents,0);assert.equal(Number((await a.query("SELECT count(*) n FROM transazioni_wallet WHERE tipo='CATTURA_RISERVA'")).rows[0].n),1);assert.equal(Number((await a.query("SELECT count(*) n FROM pagamenti WHERE corsa_id=10 AND stato='pagato'")).rows[0].n),2);
   });
 }finally{await a.query('ROLLBACK').catch(()=>{});await b.query('ROLLBACK').catch(()=>{});a.release();b.release();await pool.end();}
});
