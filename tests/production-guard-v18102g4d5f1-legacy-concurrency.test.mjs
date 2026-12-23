import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {reserveWallet} from '../services/payments/wallet-reservation.service.js';
import {captureWallet,releaseWallet} from '../services/payments/wallet-capture.service.js';
import {getWalletBalance} from '../services/payments/wallet-balance.service.js';
const u=new URL(process.env.DATABASE_URL);
if(u.hostname!=='127.0.0.1'||u.pathname!=='/turentu_production_guard_test')throw Error('DATABASE NON SICURO');
u.pathname='/turentu_wallet_concurrency_test';
const pool=new pg.Pool({connectionString:u.toString(),ssl:false,max:5});
const users=[];
let passed=0;
const pass=n=>console.log('PASS '+(++passed)+' - '+n);
async function tx(fn){
 const c=await pool.connect();
 try{
 const d=(await c.query('SELECT current_database() AS db,host(inet_server_addr()) AS host')).rows[0];
 if(d.db!=='turentu_wallet_concurrency_test'||d.host!=='127.0.0.1')throw Error('DATABASE NON SICURO');
 await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
 await c.query('SET LOCAL lock_timeout=5000');
 await c.query('SET LOCAL statement_timeout=15000');
 const result=await fn(c);
 const committed=await c.query('COMMIT');if(committed.command!=='COMMIT')throw Error('COMMIT FAILED');return result;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e}finally{c.release()}
}
async function fixture(){
 const id=await tx(async c=>{
 const id=Number((await c.query('INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo) VALUES($1,$2,$3,$4,$5) RETURNING id',['WALLET CONCURRENCY TEST',randomUUID()+'@example.invalid','cliente','test-disabled','test'])).rows[0].id);
 await c.query('INSERT INTO public.transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,$2,$3,$4)',[id,500,'RICARICA_WALLET',randomUUID()]);return id;
 });users.push(id);return id;
}
import {authorizeArWallet} from '../services/payments/ar-wallet-payment.service.js';
const balance=id=>tx(c=>getWalletBalance(c,id));
const group=async id=>tx(async c=>{const g=randomUUID();await c.query('INSERT INTO public.ar_gruppi(id,cliente_id,expires_at,prezzo_andata_cents,prezzo_ritorno_cents) VALUES($1,$2,$3,$4,$5)',[g,id,new Date(Date.now()+3600000),6000,6000]);return g});
import {authorizeArWalletTx} from '../services/payments/ar-wallet-payment.service.js';
try{
const a=await fixture();
const g=await group(a);
const blocker=await pool.connect();
try{
await blocker.query('BEGIN ISOLATION LEVEL READ COMMITTED');
await blocker.query('SET LOCAL lock_timeout=5000');
await blocker.query('SET LOCAL statement_timeout=15000');
const p=await authorizeArWalletTx(blocker,{userId:a,groupId:g});
assert.equal(Number(p.payment.importo_autorizzato_cents),12000);pass('Autorizzazione transazionale corretta');
await assert.rejects(()=>tx(async c=>{await c.query('SET LOCAL lock_timeout=500');await c.query('UPDATE public.ar_gruppi SET payment_intent_andata=\'pi_test_concurrent_legacy\' WHERE id=$1',[g])}),e=>e.code==='55P03');
pass('Riferimento legacy concorrente bloccato dal lock');
const committed=await blocker.query('COMMIT');
assert.equal(committed.command,'COMMIT');pass('Autorizzazione confermata con COMMIT');
}finally{await blocker.query('ROLLBACK').catch(()=>{});blocker.release()}
await assert.rejects(()=>tx(c=>c.query('UPDATE public.ar_gruppi SET payment_intent_andata=\'pi_test_concurrent_legacy\' WHERE id=$1',[g])),e=>e.message==='AR_LEGACY_REFERENCE_FORBIDDEN');
pass('Riferimento legacy successivo respinto dal trigger');
const quote=await tx(async c=>(await c.query('SELECT prezzo_andata_cents,prezzo_ritorno_cents,payment_intent_andata,payment_intent_ritorno FROM public.ar_gruppi WHERE id=$1',[g])).rows[0]);
assert.equal(Number(quote.prezzo_andata_cents),6000);pass('Preventivo andata invariato');
assert.equal(Number(quote.prezzo_ritorno_cents),6000);pass('Preventivo ritorno invariato');
const p=await tx(async c=>(await c.query('SELECT * FROM public.ar_pagamenti WHERE ar_group_id=$1',[g])).rows);
assert.equal(p.length,1);pass('Un solo pagamento persistente');
assert.equal(Number(p[0].importo_autorizzato_cents),12000);pass('Autorizzazione originale preservata');
assert.equal(quote.payment_intent_andata,null);pass('Nessun riferimento legacy andata persistente');
assert.equal(quote.payment_intent_ritorno,null);pass('Nessun riferimento legacy ritorno persistente');
const final=await balance(a);
assert.equal(final.balanceCents,50000);pass('Saldo contabile invariato');
assert.equal(final.reservedCents,12000);pass('Riserva finanziaria coerente');
assert.equal(final.availableCents,38000);pass('Saldo disponibile corretto');
console.log('RISULTATO '+passed+'/13 PASS');
}finally{await pool.end()}
