
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {prepareExtendedWallet,extendedWalletStatus,walletExtendedTestEnabled,expireExtendedWallet} from '../services/payments/wallet-checkout-extended.service.js';
import {getWalletBalance} from '../services/payments/wallet-balance.service.js';
import {captureWallet} from '../services/payments/wallet-capture.service.js';
process.env.NODE_ENV='test';process.env.STRIPE_SECRET_KEY='sk_test_fake';process.env.WALLET_BOOKING_ENABLED='true';process.env.WALLET_EXTENDED_TEST_ENABLED='true';
test('Extended Wallet isolated session, unified AR authorization and exact release',async t=>{
 const db=new PGlite();
 await db.exec("CREATE TABLE utente(id integer PRIMARY KEY,eliminato_il timestamptz,ambiente_operativo text DEFAULT 'produzione');INSERT INTO utente(id) VALUES(1),(2);CREATE TABLE transazioni_wallet(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,utente_id integer REFERENCES utente(id),importo numeric,tipo text,riferimento_id text);INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit'),(2,100,'test_credit')");
 for(const name of ['001_ar_coordinamento','113_wallet_reservations','114_wallet_capture_integrity','115_wallet_global_spending_guard','116_ar_unified_payments','118_ar_quote_integrity','138_wallet_checkout_extended'])await db.exec(readFileSync(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
 const client={query:async(sql,params)=>{const x=await db.query(sql,params);return {...x,rows:x.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v!=null&&['importo_cents','catturato_cents'].includes(k)?String(v):v]))),command:sql.trim().split(/\s/)[0],rowCount:x.rows.length||x.affectedRows||0}},release(){}};
 const pool={query:client.query,connect:async()=>client};
 const b=async user=>getWalletBalance(client,user??1);
 const make=(tipo,ar,price=2000,departure=Date.now()+3600000)=>({usaWallet:true,tipo,ar,tratte:(ar?[0,1]:[0]).map(i=>({ar_tratta:i?'ritorno':'andata',slot:{id:'synthetic-'+i,posti_richiesti:1,start_datetime:new Date(departure+i*3600000).toISOString()},prezzo_cents:price,massimo_cents:tipo==='popbus'?price+500:price}))});
 const input=(key,body,userId=1)=>({userId,key,body,quoteLegs:async({tratte})=>tratte,validateInTx:async(c,{quotes})=>quotes.map(l=>({ar_tratta:l.ar_tratta,prezzo_cents:l.prezzo_cents,massimo_cents:l.massimo_cents,when:l.slot.start_datetime,quoteId:l.slot.id}))});
 const close=(key,userId=1)=>extendedWalletStatus(pool,{userId,key,cancel:true});
 try {
 await t.test('TEST-only config fail-closed in production',()=>{assert.equal(walletExtendedTestEnabled(),true);process.env.NODE_ENV='production';assert.equal(walletExtendedTestEnabled(),false);process.env.NODE_ENV='test';process.env.STRIPE_SECRET_KEY='sk_live_fake';assert.equal(walletExtendedTestEnabled(),false);process.env.STRIPE_SECRET_KEY='sk_test_fake'});
 for(const [type,ar] of [['condivisa',false],['privata',true],['condivisa',true],['popbus',true]]){
  await t.test(type+' '+(ar?'AR':'single')+' hold, duplicate, retry, capture blocked, cancel',async()=>{
   const key=randomUUID(),body=make(type,ar),r=await prepareExtendedWallet(pool,input(key,body));
   const amount=body.tratte.reduce((v,l)=>v+l.massimo_cents,0);assert.equal(r.creditoRiservato,true);assert.equal(r.operativa,false);assert.equal(r.confermata,false);assert.equal((await b()).balanceCents,10000);assert.equal((await b()).reservedCents,amount);
   const again=await prepareExtendedWallet(pool,input(key,body));assert.equal(again.replay,true);assert.equal(again.checkoutId,r.checkoutId);
   await assert.rejects(prepareExtendedWallet(pool,input(randomUUID(),body)),/WALLET_EXTENDED_PREVIOUS_ACTIVE/);
   await assert.rejects(prepareExtendedWallet(pool,input(key,make(type,ar,2100))),/WALLET_EXTENDED_IDEMPOTENCY_CONFLICT/);
   assert.equal((await close(key,2)).stato,'annullata_non_creata');assert.equal((await b()).reservedCents,amount);
   const stored=(await client.query('SELECT riserva_id FROM wallet_checkout_extended WHERE id=$1',[r.checkoutId])).rows[0];await client.query('BEGIN');
   try{await captureWallet(client,{userId:1,reservationId:stored.riserva_id,amountCents:amount});await assert.rejects(client.query('SET CONSTRAINTS ALL IMMEDIATE'),/WALLET_EXTENDED_RESERVATION_INVALID|AR_WALLET_ACTIVE_RESERVATION_REQUIRED/);}finally{await client.query('ROLLBACK');}
   assert.equal((await b()).balanceCents,10000);assert.equal((await b()).reservedCents,amount);
   assert.equal((await close(key)).creditoRiservato,false);assert.equal((await close(key)).creditoRiservato,false);assert.equal((await b()).availableCents,10000);
  });
 }
 await t.test('Unfunded requests create no session or group/hold',async()=>{const key=randomUUID();await assert.rejects(prepareExtendedWallet(pool,input(key,make('privata',true,7000))),/WALLET_INSUFFICIENT_FUNDS/);assert.equal((await client.query('SELECT id FROM wallet_checkout_extended WHERE idempotency_key=$1',[key])).rowCount,0);assert.equal((await b()).reservedCents,0);assert.equal((await close(key)).stato,'annullata_non_creata');assert.equal((await prepareExtendedWallet(pool,input(key,make('privata',true,7000)))).stato,'annullata_non_creata');});
 await t.test('Expiry releases the entire reservation',async()=>{const key=randomUUID();await prepareExtendedWallet(pool,input(key,make('condivisa',false,1000,Date.now()+1200)));await new Promise(r=>setTimeout(r,1400));assert.equal(await expireExtendedWallet(pool),1);assert.equal((await b()).availableCents,10000);assert.equal((await close(key)).creditoRiservato,false);});
 }finally{await db.close();}
});
