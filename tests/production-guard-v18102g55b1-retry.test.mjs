import assert from 'node:assert/strict';
import {runTransactionWithRetry as run} from '../services/payments/transaction-retry.service.js';
let passed=0;
const pass=s=>console.log('PASS '+(++passed)+' - '+s);
const err=code=>Object.assign(new Error(code),{code});
function fixture(commitError=null,rollbackError=null,commitCommand='COMMIT'){
 const log=[];
 const pool={async connect(){log.push('CONNECT');return {async query(sql){log.push(sql);if(sql==='COMMIT'&&commitError)throw commitError;if(sql==='ROLLBACK'&&rollbackError)throw rollbackError;return {command:sql==='COMMIT'?commitCommand:sql}},release(discard){log.push(discard?'DISCARD':'RELEASE')}}}};
 return {pool,log};
}
const opts={sleep:async()=>{}};
const count=(f,s)=>f.log.filter(x=>x===s).length;
{const f=fixture();assert.equal(await run(f.pool,async()=>42,opts),42);pass('Risultato transazione corretto');assert.equal(count(f,'COMMIT'),1);pass('Un solo COMMIT');assert.equal(count(f,'RELEASE'),1);pass('Connessione rilasciata')}
{const f=fixture();let n=0;await run(f.pool,async()=>{if(++n===1)throw err('55P03')},opts);assert.equal(n,2);pass('Retry dopo conflitto lock');assert.equal(count(f,'ROLLBACK'),1);pass('Rollback prima del retry');assert.equal(count(f,'CONNECT'),2);pass('Nuova acquisizione connessione')}
{const f=fixture();let n=0;await assert.rejects(()=>run(f.pool,async()=>{n++;throw err('40P01')},opts),e=>e.code==='40P01');assert.equal(n,3);pass('Massimo tre tentativi');assert.equal(count(f,'ROLLBACK'),3);pass('Rollback di ogni tentativo fallito')}
{const f=fixture();let n=0;await assert.rejects(()=>run(f.pool,async()=>{n++;throw err('23505')},opts));assert.equal(n,1);pass('Nessun retry duplicazione')}
{const f=fixture(err('08006'));let n=0;await assert.rejects(()=>run(f.pool,async()=>{n++},opts),/TRANSACTION_COMMIT_REQUIRES_RECONCILIATION/);assert.equal(n,1);pass('Nessun retry COMMIT incerto');assert.equal(count(f,'DISCARD'),1);pass('Connessione incerta scartata')}
{const f=fixture(null,err('08006'));let n=0;await assert.rejects(()=>run(f.pool,async()=>{n++;throw err('55P03')},opts));assert.equal(n,1);assert.equal(count(f,'DISCARD'),1);pass('Rollback fallito impedisce retry')}
{const f=fixture(null,null,'ROLLBACK');let n=0;await assert.rejects(()=>run(f.pool,async()=>{n++;return 42},opts),e=>e.code==='TURENTU_COMMIT_REJECTED');pass('Falso successo COMMIT bloccato');assert.equal(n,1);pass('Nessun retry dopo rollback confermato');assert.equal(count(f,'DISCARD'),1);pass('Connessione anomala scartata');assert.equal(count(f,'COMMIT'),1);pass('Nessun secondo tentativo COMMIT')}
console.log('RISULTATO '+passed+'/16 PASS');
