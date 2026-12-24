import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { reservePopbusWalletTx,releasePopbusWalletTx,popbusHoldReference } from './popbus-wallet-hold.service.mjs';
import { getWalletBalance } from '../../services/payments/wallet-balance.service.js';
import { captureWallet,releaseWallet } from '../../services/payments/wallet-capture.service.js';
import { reserveWallet } from '../../services/payments/wallet-reservation.service.js';

test('PopBus wallet hold development foundation (in-memory PostgreSQL)',async t=>{
  const db=new PGlite();
  const client={query:async(sql,params)=>{const x=await db.query(sql,params);return {...x,rows:x.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v!=null&&["importo_cents","catturato_cents"].includes(k)?String(v):v]))),rowCount:x.rows.length||x.affectedRows||0};}};
  const q=(s,p)=>client.query(s,p);
  async function tx(fn){await q('BEGIN');try{const result=await fn();await q('SET CONSTRAINTS ALL IMMEDIATE');await q('COMMIT');return result;}catch(e){await q('ROLLBACK');throw e;}}
  async function req(id,options={}){
    const tok=options.token??randomUUID(), owner=options.owner??1, price=options.price??'25.00', max=options.max??price;
    await q(`INSERT INTO richieste_pop_bus(id,cliente_id,request_id,prezzo,prezzo_massimo_autorizzato,payment_intent_id,conferma_entro,stato,stato_territoriale,ar_vincolata,ar_group_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,'in_attesa','provvisorio',$8,$9)`,[id,owner,tok,price,max,popbusHoldReference(tok),options.expired?new Date(Date.now()-10000):new Date(Date.now()+3600000),options.ar??false,options.ar?randomUUID():null]);
    return {requestId:id,userId:owner};
  }
  async function hold(id,opts){return tx(async()=>reservePopbusWalletTx(client,await req(id,opts)));}
  try{
    await db.exec(`CREATE TABLE utente(id integer PRIMARY KEY,eliminato_il timestamptz);
      INSERT INTO utente VALUES(1,null),(2,null);
      CREATE TABLE transazioni_wallet(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,utente_id integer REFERENCES utente(id),importo numeric,tipo text,riferimento_id text);
      INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit'),(2,100,'test_credit');
      CREATE TABLE richieste_pop_bus(id bigint PRIMARY KEY,cliente_id integer REFERENCES utente(id),request_id uuid,prezzo numeric,
         prezzo_massimo_autorizzato numeric,payment_intent_id text,conferma_entro timestamptz,stato text,stato_territoriale text,corsa_id bigint,ar_vincolata boolean,ar_group_id uuid);
      `);
    for(const n of ['113_wallet_reservations','114_wallet_capture_integrity','115_wallet_global_spending_guard'])await db.exec(readFileSync(new URL('../../migrations/'+n+'.sql',import.meta.url),'utf8'));
    await db.exec('ALTER TABLE wallet_riserve ADD CONSTRAINT wallet_riserve_binding_unique UNIQUE(id,utente_id,servizio,riferimento_id,importo_cents)');
    await db.exec(readFileSync(new URL('../../migrations/133_popbus_wallet_hold.sql',import.meta.url),'utf8'));
    let h;
    await t.test('reserve: no debit, available balance reduced',async()=>{
      h=await hold(1);assert.equal(h.alreadyReserved,false);assert.equal((await getWalletBalance(client,1)).availableCents,7500);assert.equal((await getWalletBalance(client,1)).balanceCents,10000);
      assert.equal(Number((await q('SELECT count(*) n FROM transazioni_wallet WHERE utente_id=1 AND importo<0')).rows[0].n),0);
    });
    await t.test('idempotent retry returns same reservation',async()=>{
      const again=await tx(()=>reservePopbusWalletTx(client,{requestId:1,userId:1}));assert.equal(again.alreadyReserved,true);assert.equal(again.hold.reservation_id,h.hold.reservation_id);assert.equal((await getWalletBalance(client,1)).availableCents,7500);
    });
    await t.test('different customer rejected',async()=>assert.rejects(tx(()=>reservePopbusWalletTx(client,{requestId:1,userId:2})),/REQUEST_NOT_FOUND/));
    await t.test('price mismatch rejected, rollback request',async()=>{
      await assert.rejects(hold(2,{max:'30'}),/PRICE_MISMATCH/);assert.equal((await q('SELECT * FROM richieste_pop_bus WHERE id=2')).rows.length,0);
    });
    await t.test('expired request rejected',async()=>assert.rejects(hold(3,{expired:true}),/DEADLINE_EXPIRED/));
    await t.test('round trip rejected',async()=>assert.rejects(hold(4,{ar:true}),/INVALID_REQUEST/));
    await t.test('insufficient available credit, no orphan',async()=>{
      await assert.rejects(hold(5,{price:'75.01'}),/INSUFFICIENT_FUNDS/);assert.equal((await q('SELECT * FROM richieste_pop_bus WHERE id=5')).rows.length,0);
    });
    await t.test('marker cannot commit without reservation',async()=>assert.rejects(tx(()=>req(6)),/BINDING_MISMATCH/));
    await t.test('orphan reservation rejected',async()=>assert.rejects(tx(()=>reserveWallet(client,{userId:1,service:'popbus_single',referenceId:randomUUID(),amountCents:100})),/ORPHAN_RESERVATION/));
    await t.test('price/reference changes forbidden',async()=>{
      await assert.rejects(tx(()=>q('UPDATE richieste_pop_bus SET prezzo=24 WHERE id=1')),/REQUEST_IMMUTABLE/);
      await assert.rejects(tx(()=>q('UPDATE richieste_pop_bus SET payment_intent_id=$1 WHERE id=1',['pi_other'])),/REQUEST_IMMUTABLE/);
    });
    await t.test('release while demand active blocked',async()=>assert.rejects(tx(()=>releasePopbusWalletTx(client,{requestId:1,userId:1})),/RELEASE_BLOCKED/));
    await t.test('reserved balance not spendable by legacy debit',async()=>{
      await assert.rejects(tx(()=>q("INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,-75.01,'legacy_payment')")),/INSUFFICIENT_AVAILABLE_FUNDS/);
    });
    await t.test('generic release cannot bypass active request',async()=>{
      await assert.rejects(tx(()=>releaseWallet(client,{userId:1,reservationId:h.hold.reservation_id})),/ACTIVE_REQUIRED/);
    });
    await t.test('no legacy capture or conversion before lifecycle integration',async()=>{
      await assert.rejects(tx(()=>captureWallet(client,{userId:1,reservationId:h.hold.reservation_id,amountCents:2500})),/ACTIVE_REQUIRED/);
      await assert.rejects(tx(()=>q("UPDATE richieste_pop_bus SET stato='convertita',corsa_id=10 WHERE id=1")),/CONVERSION_NOT_ENABLED/);
      assert.equal((await getWalletBalance(client,1)).balanceCents,10000);
    });
    await t.test('terminal transition requires release in same transaction',async()=>assert.rejects(tx(()=>q("UPDATE richieste_pop_bus SET stato='annullata' WHERE id=1")),/RELEASE_REQUIRED/));
    await t.test('cancellation releases availability, repeated release idempotent',async()=>{
      const first=await tx(async()=>{await q("UPDATE richieste_pop_bus SET stato='annullata' WHERE id=1");return releasePopbusWalletTx(client,{requestId:1,userId:1});});
      assert.equal(first.alreadyReleased,false);
      assert.equal((await getWalletBalance(client,1)).availableCents,10000);
      const again=await tx(()=>releasePopbusWalletTx(client,{requestId:1,userId:1}));assert.equal(again.alreadyReleased,true);
      await assert.rejects(tx(()=>q("UPDATE richieste_pop_bus SET stato='in_attesa' WHERE id=1")),/TERMINAL_REQUEST/);
    });
    await t.test('expiry releases availability atomically',async()=>{
      await hold(7);
      await tx(async()=>{await q("UPDATE richieste_pop_bus SET stato='scaduta',stato_territoriale='scaduto' WHERE id=7");await releasePopbusWalletTx(client,{requestId:7,userId:1});});
      assert.equal((await getWalletBalance(client,1)).availableCents,10000);
      assert.equal(Number((await q('SELECT count(*) n FROM transazioni_wallet WHERE utente_id=1 AND importo<0')).rows[0].n),0);
    });
  }finally{await db.close();}
});
