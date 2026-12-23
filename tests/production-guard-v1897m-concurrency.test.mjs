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
const a=await fixture();
const r1=await Promise.allSettled([reserve(req(a)),reserve(req(a))]);
assert.equal(r1.filter(x=>x.status==='fulfilled').length,1);
assert.match(r1.find(x=>x.status==='rejected').reason.message,/WALLET_INSUFFICIENT_FUNDS/);pass('Una sola riserva concorrente autorizzata');
assert.equal((await balance(a)).availableCents,2000);pass('Saldo disponibile 20 euro');
assert.equal(await count(a,'wallet_riserve'),1);pass('Una sola riserva persistita');
const b=await fixture();
const same=req(b);
const r2=await Promise.all([reserve(same),reserve(same)]);
assert.equal(r2[0].reservation.id,r2[1].reservation.id);pass('Riserva concorrente idempotente');
assert.equal(r2.filter(x=>x.alreadyReserved).length,1);pass('Una sola creazione effettiva');
const cr={userId:b,reservationId:r2[0].reservation.id,amountCents:8000};
const r3=await Promise.all([capture(cr),capture(cr)]);
assert.equal(r3.filter(x=>x.alreadyCaptured).length,1);pass('Cattura concorrente idempotente');
assert.equal(await count(b,'transazioni_wallet'),2);pass('Un solo addebito oltre alla ricarica');
assert.deepEqual(await balance(b),{balanceCents:2000,reservedCents:0,availableCents:2000,overdrawn:false});pass('Saldo finale cattura corretto');
const d=await fixture();
const rr=await reserve(req(d));
const op={userId:d,reservationId:rr.reservation.id,amountCents:8000};
const r4=await Promise.allSettled([capture(op),release(op)]);
assert.equal(r4.filter(x=>x.status==='fulfilled').length,1);
assert.match(r4.find(x=>x.status==='rejected').reason.message,/WALLET_RESERVATION_CLOSED/);pass('Cattura e rilascio mutuamente esclusivi');
const final=await balance(d);
assert.equal(final.reservedCents,0);assert.equal(final.overdrawn,false);pass('Nessuna riserva residua');
assert.equal(final.availableCents,r4[0].status==='fulfilled'?2000:10000);pass('Saldo coerente con operazione vincente');
assert.equal(await count(d,'transazioni_wallet'),r4[0].status==='fulfilled'?2:1);pass('Movimenti contabili coerenti');
const debit=id=>tx(c=>c.query('INSERT INTO public.transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,$2,$3,$4)',[id,-80,'pagamento_corsa',randomUUID()]));
const directReserve=id=>tx(c=>c.query('INSERT INTO public.wallet_riserve(utente_id,servizio,riferimento_id,importo_cents) VALUES($1,$2,$3,$4)',[id,'concurrency_sql',randomUUID(),8000]));
const verifyRace=async(id,ops,label)=>{const r=await Promise.allSettled(ops);assert.equal(r.filter(x=>x.status==='fulfilled').length,1);assert.match(r.find(x=>x.status==='rejected').reason.message,/WALLET_INSUFFICIENT_AVAILABLE_FUNDS/);pass(label);const b=await balance(id);assert.equal(b.availableCents,2000);assert.equal(b.overdrawn,false);pass('Saldo disponibile coerente dopo concorrenza');};
const e=await fixture();
await verifyRace(e,[debit(e),debit(e)],'Due addebiti SQL concorrenti');
const f=await fixture();
await verifyRace(f,[directReserve(f),directReserve(f)],'Due riserve SQL concorrenti');
const g=await fixture();
await verifyRace(g,[debit(g),directReserve(g)],'Addebito e riserva SQL concorrenti');
console.log('RISULTATO '+passed+'/18 PASS');
}finally{
await pool.end();console.log('FIXTURE CONSERVATE NEL DATABASE ISOLATO');
}
