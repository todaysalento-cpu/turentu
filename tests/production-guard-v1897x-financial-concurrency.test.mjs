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
import {creditWalletRecharge} from '../services/payments/wallet-recharge.service.js';
import {randomUUID as uuidFinancial} from 'node:crypto';
const intent=(id)=>({id:'pi_test_'+uuidFinancial(),status:'succeeded',currency:'eur',amount:5000,amount_received:5000,metadata:{tipo:'RICARICA_WALLET',clienteId:String(id)}});
try{
const a=await fixture();
const b=await fixture();
const pi=intent(a);
const recharge=x=>tx(c=>creditWalletRecharge(c,x));
const rr=await Promise.all([recharge(pi),recharge(pi)]);
assert.equal(rr.filter(x=>!x.alreadyCredited).length,1);pass('Una sola ricarica concorrente effettiva');
assert.equal((await balance(a)).balanceCents,15000);pass('Saldo ricarica corretto');
assert.equal(await count(a,'transazioni_wallet'),2);pass('Nessuna ricarica duplicata');
const pi2=intent(a);
const other={...pi2,metadata:{...pi2.metadata,clienteId:String(b)}};
const mixed=await Promise.allSettled([recharge(pi2),recharge(other)]);
assert.equal(mixed.filter(x=>x.status==='fulfilled').length,1);pass('Un solo proprietario del PaymentIntent');
assert.equal(mixed.find(x=>x.status==='rejected').reason.code,'RECHARGE_OWNERSHIP_CONFLICT');pass('Conflitto proprietario ricarica rilevato');
assert.equal((await balance(a)).balanceCents+(await balance(b)).balanceCents,30000);pass('Totale contabile integro');
const ref=uuidFinancial();
const r1={...req(a),referenceId:ref};
const r2={...r1,userId:b};
const rs=await Promise.allSettled([reserve(r1),reserve(r2)]);
assert.equal(rs.filter(x=>x.status==='fulfilled').length,1);pass('Unica riserva globale concorrente');
assert.equal(rs.find(x=>x.status==='rejected').reason.message,'WALLET_RESERVATION_CONFLICT');pass('Conflitto riserva gestito');
assert.equal((await balance(a)).reservedCents+(await balance(b)).reservedCents,8000);pass('Nessuna doppia riserva');
const winner=rs[0].status==='fulfilled'?a:b;
const loser=winner===a?b:a;
const row=rs.find(x=>x.status==='fulfilled').value.reservation;
const blocker=await pool.connect();
try{
await blocker.query('BEGIN ISOLATION LEVEL READ COMMITTED');
await blocker.query('SELECT id FROM public.wallet_riserve WHERE id=$1 FOR UPDATE',[row.id]);
await assert.rejects(()=>tx(async c=>{await c.query('SET LOCAL lock_timeout=500');return reserveWallet(c,{...r1,userId:loser})}),e=>e.message==='WALLET_RESERVATION_CONFLICT');
pass('Riserva altrui respinta senza attendere il lock');
}finally{await blocker.query('ROLLBACK').catch(()=>{});blocker.release()}
console.log('RISULTATO '+passed+'/10 PASS');
}finally{await pool.end()}
