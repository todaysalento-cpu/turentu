import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { popbusHoldReference } from './popbus-wallet-hold.service.mjs';
import { claimPopbusWalletAttemptTx, completePopbusWalletAttemptTx,inspectPopbusWalletAttempt,closePopbusWalletAttemptTx } from './popbus-wallet-attempt.service.mjs';
import { getWalletBalance } from '../../services/payments/wallet-balance.service.js';

test('PopBus wallet attempt shared idempotency, status and cancellation (in-memory PostgreSQL)',async t=>{
  const db=new PGlite();
  const client={query:async(sql,params)=>{const x=await db.query(sql,params);return {...x,rows:x.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v!=null&&['importo_cents','catturato_cents'].includes(k)?String(v):v]))),rowCount:x.rows.length||x.affectedRows||0};}};
  const q=(s,p)=>client.query(s,p);
  async function tx(fn){await q('BEGIN');try{const result=await fn();await q('SET CONSTRAINTS ALL IMMEDIATE');await q('COMMIT');return result;}catch(e){await q('ROLLBACK');throw e;}}
  const key=randomUUID(), other=randomUUID(), userId=1, body={quote:'l2',prezzo:25,points:['A','B']};
  const claim=(key,extra={})=>claimPopbusWalletAttemptTx(client,{userId,key,body,...extra});
  async function start(k,id,options={}){
    const c=await claim(k);
    if(c.replay)return c;
    const token=c.record.request_id;
    await q(`INSERT INTO richieste_pop_bus(id,cliente_id,request_id,prezzo,prezzo_massimo_autorizzato,payment_intent_id,conferma_entro,stato,stato_territoriale,ar_vincolata)
        VALUES($1,$2,$3,25,25,$4,$5,'in_attesa','provvisorio',false)`,[id,userId,token,popbusHoldReference(token),new Date(Date.now()+3600000)]);
    return completePopbusWalletAttemptTx(client,{userId,key:k,requestId:id,requestToken:options.invalidToken?randomUUID():token});
  }
  const status=(k,user=userId)=>inspectPopbusWalletAttempt(client,{userId:user,key:k});
  const close=(k,reason,user=userId)=>closePopbusWalletAttemptTx(client,{userId:user,key:k,reason});
  try{
    await db.exec(`CREATE TABLE utente(id integer PRIMARY KEY,eliminato_il timestamptz);
      INSERT INTO utente VALUES(1,null),(2,null);
      CREATE TABLE transazioni_wallet(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,utente_id integer REFERENCES utente(id),importo numeric,tipo text,riferimento_id text);
      INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit'),(2,100,'test_credit');
      CREATE TABLE richieste_pop_bus(id bigint PRIMARY KEY,cliente_id integer REFERENCES utente(id),request_id uuid,prezzo numeric,
         prezzo_massimo_autorizzato numeric,payment_intent_id text,conferma_entro timestamptz,stato text,stato_territoriale text,corsa_id bigint,ar_vincolata boolean,ar_group_id uuid);
      `);
    for(const n of ['113_wallet_reservations','114_wallet_capture_integrity','115_wallet_global_spending_guard','130_booking_idempotency','131_booking_attempt_cancellation'])
      await db.exec(readFileSync(new URL('../../migrations/'+n+'.sql',import.meta.url),'utf8'));
    await db.exec('ALTER TABLE wallet_riserve ADD CONSTRAINT wallet_riserve_binding_unique UNIQUE(id,utente_id,servizio,riferimento_id,importo_cents)');
    for(const n of ['133_popbus_wallet_hold','134_popbus_wallet_attempt'])await db.exec(readFileSync(new URL('../../migrations/'+n+'.sql',import.meta.url),'utf8'));
    let h;
    await t.test('atomically reserve request and complete shared attempt',async()=>{
      h=await tx(()=>start(key,1));assert.equal(h.record.payment_method,'wallet_popbus');assert.equal(h.record.stato,'completata');assert.equal((await getWalletBalance(client,userId)).availableCents,7500);
    });
    await t.test('same request key replays without extra hold or debit',async()=>{
      const again=await tx(()=>start(key,2));assert.equal(again.replay,true);assert.equal(again.record.request_id,h.record.request_id);
      assert.equal((await getWalletBalance(client,userId)).availableCents,7500);assert.equal((await q('SELECT * FROM richieste_pop_bus')).rows.length,1);
    });
    await t.test('changed payload rejected; key cannot switch method',async()=>{
      await assert.rejects(tx(()=>claim(key,{body:{...body,prezzo:26}})),/PAYLOAD_CONFLICT/);
      await assert.rejects(tx(()=>q('INSERT INTO booking_idempotency(cliente_id,idempotency_key,request_hash,request_id,payment_method) VALUES($1,$2,$3,$4,$5)',[userId,key,'f'.repeat(64),randomUUID(),'wallet'])),/unique|duplicate/i);
    });
    await t.test('prior private key rejected',async()=>{
      await tx(()=>q('INSERT INTO booking_idempotency(cliente_id,idempotency_key,request_hash,request_id,payment_method) VALUES($1,$2,$3,$4,$5)',[userId,other,'f'.repeat(64),randomUUID(),'wallet']));
      await assert.rejects(tx(()=>claim(other)),/PAYLOAD_CONFLICT/);
    });
    await t.test('previously cancelled key cannot create hold',async()=>{
      const k=randomUUID();
      await tx(()=>q('INSERT INTO booking_attempt_cancellations(cliente_id,idempotency_key) VALUES($1,$2)',[userId,k]));
      await assert.rejects(tx(()=>start(k,4)),/BOOKING_IDEMPOTENCY_CANCELLED/);
    });
    await t.test('orphan attempt cannot commit',async()=>assert.rejects(tx(()=>claim(randomUUID())),/ATTEMPT_NOT_COMPLETED/));
    await t.test('invalid request token rolls back entire attempt and request',async()=>{
      const k=randomUUID();await assert.rejects(tx(()=>start(k,5,{invalidToken:true})),/INVALID_STATE/);
      assert.equal((await q('SELECT * FROM booking_idempotency WHERE idempotency_key=$1',[k])).rows.length,0);
      assert.equal((await q('SELECT * FROM richieste_pop_bus WHERE id=5')).rows.length,0);
    });
    await t.test('hold receipt distinct from paid; owner-only status',async()=>{
      const r=await status(key);assert.equal(r.creditoRiservato,true);assert.equal(r.pagatoConWallet,false);assert.equal(r.importoRiservato,25);assert.equal(r.stato,'credito_riservato');assert.equal(await status(key,2),null);
    });
    await t.test('early expiry and cross-owner cancel denied',async()=>{
      await assert.rejects(tx(()=>close(key,'expiry')),/NOT_EXPIRED/);
      await assert.rejects(tx(()=>close(key,'cancel',2)),/NOT_FOUND/);
      assert.equal((await getWalletBalance(client,userId)).availableCents,7500);
    });
    await t.test('cancel closes original request and releases without debit; replay remains closed',async()=>{
      const r=await tx(()=>close(key,'cancel'));assert.equal(r.stato,'credito_rilasciato');assert.equal(r.nuovoPagamentoConsentito,true);
      assert.equal((await getWalletBalance(client,userId)).availableCents,10000);
      const again=await tx(()=>close(key,'cancel'));assert.equal(again.stato,'credito_rilasciato');
      const retry=await tx(()=>start(key,6));assert.equal(retry.replay,true);assert.equal((await q('SELECT * FROM richieste_pop_bus')).rows.length,1);
    });
  }finally{await db.close();}
});
