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
const first=await pool.connect();
const second=await pool.connect();
try{
await first.query('BEGIN ISOLATION LEVEL READ COMMITTED');
await second.query('BEGIN ISOLATION LEVEL READ COMMITTED');
await first.query('SET LOCAL statement_timeout=15000');
await second.query('SET LOCAL statement_timeout=15000');
await second.query('SET LOCAL lock_timeout=10000');
const p=await authorizeArWalletTx(first,{userId:a,groupId:g});
assert.equal(Number(p.payment.importo_autorizzato_cents),12000);pass('Autorizzazione transazionale corretta');
const pid=(await second.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
const pending=second.query('UPDATE public.ar_gruppi SET prezzo_andata_cents=8000 WHERE id=$1',[g]).then(value=>({value}),error=>({error}));
let waiting=false;
for(let i=0;i<100;i++){const r=await first.query('SELECT cardinality(pg_blocking_pids($1)) AS n',[pid]);if(Number(r.rows[0].n)>0){waiting=true;break}await new Promise(r=>setTimeout(r,25))}
assert.equal(waiting,true);pass('Attesa reale del lock verificata');
assert.equal((await first.query('COMMIT')).command,'COMMIT');pass('Autorizzazione confermata');
const outcome=await pending;
assert.equal(outcome.error?.message,'AR_ORIGINAL_QUOTE_IMMUTABLE');pass('Modifica in attesa respinta dopo COMMIT');
await second.query('ROLLBACK');
}finally{await first.query('ROLLBACK').catch(()=>{});await second.query('ROLLBACK').catch(()=>{});first.release();second.release()}
const quote=await tx(async c=>(await c.query('SELECT prezzo_andata_cents,prezzo_ritorno_cents FROM public.ar_gruppi WHERE id=$1',[g])).rows[0]);
assert.equal(Number(quote.prezzo_andata_cents),6000);pass('Preventivo andata invariato');
assert.equal(Number(quote.prezzo_ritorno_cents),6000);pass('Preventivo ritorno invariato');
const p=await tx(async c=>(await c.query('SELECT * FROM public.ar_pagamenti WHERE ar_group_id=$1',[g])).rows);
assert.equal(p.length,1);pass('Un solo pagamento persistente');
assert.equal(Number(p[0].importo_autorizzato_cents),12000);pass('Importo autorizzato preservato');
const final=await balance(a);
assert.equal(final.balanceCents,50000);pass('Saldo contabile invariato');
assert.equal(final.reservedCents,12000);pass('Riserva finanziaria coerente');
assert.equal(final.availableCents,38000);pass('Saldo disponibile corretto');
console.log('RISULTATO '+passed+'/11 PASS');
}finally{await pool.end()}
