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
try{
const a=await fixture();
const g=await group(a);
const initial=await balance(a);
assert.equal(initial.balanceCents,50000);pass('Saldo iniziale 500 euro');
const results=await Promise.all([authorizeArWallet(pool,{userId:a,groupId:g}),authorizeArWallet(pool,{userId:a,groupId:g})]);
assert.equal(results.length,2);pass('Entrambe le richieste concorrenti completate');
assert.equal(results.filter(x=>!x.alreadyAuthorized).length,1);pass('Una sola autorizzazione effettiva');
assert.equal(results.filter(x=>x.alreadyAuthorized).length,1);pass('Seconda autorizzazione idempotente');
assert.equal(results[0].payment.id,results[1].payment.id);pass('Identificativo pagamento identico');
assert.equal(results[0].payment.wallet_reservation_id,results[1].payment.wallet_reservation_id);pass('Identificativo riserva identico');
const p=await tx(async c=>(await c.query('SELECT * FROM public.ar_pagamenti WHERE ar_group_id=$1',[g])).rows);
assert.equal(p.length,1);pass('Un solo pagamento persistente');
assert.equal(p[0].stato,'autorizzato');pass('Pagamento autorizzato');
assert.equal(Number(p[0].importo_autorizzato_cents),12000);pass('Importo autorizzato corretto');
const r=await tx(async c=>(await c.query('SELECT * FROM public.wallet_riserve WHERE utente_id=$1',[a])).rows);
assert.equal(r.length,1);pass('Una sola riserva persistente');
assert.equal(Number(r[0].importo_cents),12000);pass('Importo riservato corretto');
const final=await balance(a);
assert.equal(final.balanceCents,50000);pass('Saldo contabile invariato');
assert.equal(final.reservedCents,12000);pass('Nessuna doppia riserva');
assert.equal(final.availableCents,38000);pass('Saldo disponibile corretto');
const ledger=await tx(async c=>(await c.query('SELECT count(*) AS n FROM public.transazioni_wallet WHERE utente_id=$1',[a])).rows[0]);
assert.equal(Number(ledger.n),1);pass('Nessun addebito anticipato');
console.log('RISULTATO '+passed+'/15 PASS');
}finally{await pool.end()}
