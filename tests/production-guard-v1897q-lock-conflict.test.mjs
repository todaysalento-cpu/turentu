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
 await c.query('COMMIT');return result;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e}finally{c.release()}
}
async function fixture(){
 const id=await tx(async c=>{
 const id=Number((await c.query('INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo) VALUES($1,$2,$3,$4,$5) RETURNING id',['WALLET CONCURRENCY TEST',randomUUID()+'@example.invalid','cliente','test-disabled','test'])).rows[0].id);
 await c.query('INSERT INTO public.transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,$2,$3,$4)',[id,100,'RICARICA_WALLET',randomUUID()]);return id;
 });users.push(id);return id;
}
const req=(userId,amountCents=8000)=>({userId,service:'viaggi_ar',referenceId:randomUUID(),amountCents});
const reserve=r=>tx(c=>reserveWallet(c,r));
const capture=r=>tx(c=>captureWallet(c,r));
const release=r=>tx(c=>releaseWallet(c,r));
const balance=id=>tx(c=>getWalletBalance(c,id));
const count=(id,table)=>tx(async c=>Number((await c.query('SELECT COUNT(*) AS n FROM public.'+table+' WHERE utente_id=$1',[id])).rows[0].n));
try{
const id=await fixture();
const r=(await reserve(req(id))).reservation;
const a=await pool.connect();
const b=await pool.connect();
try{
await a.query('BEGIN ISOLATION LEVEL READ COMMITTED');
await b.query('BEGIN ISOLATION LEVEL READ COMMITTED');
await a.query('SET LOCAL statement_timeout=5000');
await b.query('SET LOCAL statement_timeout=5000');
await a.query('SELECT id FROM public.utente WHERE id=$1 FOR UPDATE',[id]);
pass('Lock utente acquisito dalla connessione A');
await assert.rejects(()=>b.query('UPDATE public.wallet_riserve SET stato=$2,closed_at=now() WHERE id=$1',[r.id,'rilasciata']),e=>e.code==='55P03');
pass('Conflitto NOWAIT rilevato con codice 55P03');
await b.query('ROLLBACK');
pass('Transazione concorrente annullata');
await captureWallet(a,{userId:id,reservationId:r.id,amountCents:8000});
await a.query('COMMIT');
pass('Cattura originale completata');
assert.deepEqual(await balance(id),{balanceCents:2000,reservedCents:0,availableCents:2000,overdrawn:false});
pass('Saldo finale integro');
assert.equal(await count(id,'transazioni_wallet'),2);
pass('Nessun doppio movimento contabile');
console.log('RISULTATO '+passed+'/6 PASS');
}finally{await a.query('ROLLBACK').catch(()=>{});await b.query('ROLLBACK').catch(()=>{});a.release();b.release()}
}finally{await pool.end()}
