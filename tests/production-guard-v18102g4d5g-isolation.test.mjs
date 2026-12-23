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
async function isolated(level,fn){
if(!['REPEATABLE READ','SERIALIZABLE'].includes(level))throw Error('INVALID ISOLATION');
const c=await pool.connect();
try{
const d=(await c.query('SELECT current_database() AS db,host(inet_server_addr()) AS host')).rows[0];
assert.equal(d.db,'turentu_wallet_concurrency_test');
assert.equal(d.host,'127.0.0.1');
await c.query('BEGIN ISOLATION LEVEL '+level);
await c.query('SET LOCAL statement_timeout=15000');
return await fn(c);
}finally{await c.query('ROLLBACK').catch(()=>{});c.release()}
}
try{
const a=await fixture();
const g=await group(a);
const initial=await balance(a);
for(const level of ['REPEATABLE READ','SERIALIZABLE']){
await assert.rejects(()=>isolated(level,c=>c.query('UPDATE public.ar_gruppi SET prezzo_andata_cents=8000 WHERE id=$1',[g])),e=>e.code==='25000'&&e.message==='AR_QUOTE_ISOLATION_UNSUPPORTED');
pass(level+' modifica preventivo respinta');
for(const method of ['stripe','wallet']){
await assert.rejects(()=>isolated(level,c=>c.query('INSERT INTO public.ar_pagamenti(ar_group_id,cliente_id,metodo,importo_autorizzabile_cents) VALUES($1,$2,$3,$4)',[g,a,method,12000])),e=>e.code==='25000'&&e.message==='AR_QUOTE_ISOLATION_UNSUPPORTED');
pass(level+' pagamento '+method+' respinto');
}
}
const quote=await tx(async c=>(await c.query('SELECT prezzo_andata_cents,prezzo_ritorno_cents FROM public.ar_gruppi WHERE id=$1',[g])).rows[0]);
assert.equal(Number(quote.prezzo_andata_cents),6000);assert.equal(Number(quote.prezzo_ritorno_cents),6000);pass('Preventivo originale integro');
const n=await tx(async c=>(await c.query('SELECT count(*) AS n FROM public.ar_pagamenti WHERE ar_group_id=$1',[g])).rows[0]);
assert.equal(Number(n.n),0);pass('Nessun pagamento non autorizzato persistente');
assert.deepEqual(await balance(a),initial);pass('Nessun effetto finanziario residuo');
const result=await authorizeArWallet(pool,{userId:a,groupId:g});
assert.equal(Number(result.payment.importo_autorizzato_cents),12000);pass('READ COMMITTED autorizzazione consentita');
const final=await balance(a);
assert.equal(final.balanceCents,50000);assert.equal(final.reservedCents,12000);assert.equal(final.availableCents,38000);pass('Saldo finale e riserva coerenti');
console.log('RISULTATO '+passed+'/11 PASS');
}finally{await pool.end()}
