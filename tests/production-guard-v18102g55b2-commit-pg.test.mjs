import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {runTransactionWithRetry as run} from '../services/payments/transaction-retry.service.js';
const u=new URL(process.env.DATABASE_URL);
if(u.hostname!=='127.0.0.1'||u.pathname!=='/turentu_production_guard_test')throw Error('DATABASE NON SICURO');
const pool=new pg.Pool({connectionString:u.toString(),ssl:false,max:2});
let passed=0;const pass=s=>console.log('PASS '+(++passed)+' - '+s);
const email=randomUUID()+'@example.invalid';
let attempts=0;let sqlError=false;
try{
const d=(await pool.query('SELECT current_database() AS db,host(inet_server_addr()) AS host')).rows[0];
assert.equal(d.db,'turentu_production_guard_test');assert.equal(d.host,'127.0.0.1');pass('Database locale verificato');
await assert.rejects(()=>run(pool,async c=>{
attempts++;
await c.query('INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo) VALUES($1,$2,$3,$4,$5)',['COMMIT TEST',email,'cliente','test-disabled','test']);
try{await c.query('SELECT 1/0')}catch(e){assert.equal(e.code,'22012');sqlError=true}
return {success:true};
},{sleep:async()=>{}}),e=>e.code==='TURENTU_COMMIT_REJECTED');
pass('Falso successo COMMIT reale bloccato');
assert.equal(sqlError,true);pass('Errore SQL intenzionale verificato');
assert.equal(attempts,1);pass('Nessun retry dopo rollback certo');
const r=await pool.query('SELECT count(*) AS n FROM public.utente WHERE email=$1',[email]);
assert.equal(Number(r.rows[0].n),0);pass('Record inserito non persistito');
const ok=await run(pool,async c=>Number((await c.query('SELECT 42 AS n')).rows[0].n));
assert.equal(ok,42);pass('Motore transazionale ancora operativo');
console.log('RISULTATO '+passed+'/6 PASS');
}finally{await pool.end()}
