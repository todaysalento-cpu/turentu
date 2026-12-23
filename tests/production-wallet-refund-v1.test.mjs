
import assert from 'node:assert/strict';
import pg from 'pg';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';

import {
  getWalletBalance
} from '../services/payments/wallet-balance.service.js';

const url=new URL(process.env.DATABASE_URL);

assert.equal(url.hostname,'127.0.0.1');

url.pathname='/turentu_wallet_concurrency_test';

const c=new pg.Client({
  connectionString:url.toString(),
  ssl:false
});

let passed=0;
let transaction=false;

function pass(name){
  console.log('PASS '+(++passed)+' - '+name);
}

async function reject(operation,code,message){

  await c.query('SAVEPOINT test_rejection');

  let error;

  try{
    await operation();
  }catch(e){
    error=e;
  }finally{
    await c.query('ROLLBACK TO SAVEPOINT test_rejection');
    await c.query('RELEASE SAVEPOINT test_rejection');
  }

  assert.ok(error,'Operazione non bloccata');
  assert.equal(error.code,code);

  if(message){
    assert.equal(error.message,message);
  }
}

async function createUser(){

  return Number((await c.query(`
    INSERT INTO public.utente
      (nome,email,tipo,password,ambiente_operativo)
    VALUES ($1,$2,'cliente','test-disabled','test')
    RETURNING id
  `,[
    'WALLET REFUND TEST',
    randomUUID()+'@example.invalid'
  ])).rows[0].id);

}

async function movement(user,type,amount,ref){

  return c.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id,tipo,importo,riferimento_id)
    VALUES ($1,$2,$3,$4)
    RETURNING id
  `,[user,type,amount,ref]);

}

async function balance(user){
  return (await getWalletBalance(c,user)).balanceCents;
}

try{

  await c.connect();

  const d=(await c.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `)).rows[0];

  assert.equal(d.db,'turentu_wallet_concurrency_test');
  assert.equal(d.host,'127.0.0.1');

  pass('Database locale verificato');

  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  transaction=true;

  const sql=fs.readFileSync(
    'migrations/125_wallet_refund_integrity.sql',
    'utf8'
  ).trim().replace(/^BEGIN;/i,'').replace(/COMMIT;$/i,'');

  await c.query(sql);

  pass('Migrazione 125 temporanea');

  const user=await createUser();
  const other=await createUser();
  const ref=randomUUID();

  await movement(user,'RICARICA_WALLET','100.00',randomUUID());

  assert.equal(await balance(user),10000);

  pass('Credito iniziale 100 euro');

  await movement(user,'pagamento_corsa','-35.00',ref);

  assert.equal(await balance(user),6500);

  pass('Addebito corsa 35 euro');

  await reject(
    ()=>movement(user,'pagamento_corsa','-35.00',ref),
    '23505'
  );

  pass('Doppio addebito bloccato');

  await reject(
    ()=>movement(user,'RIMBORSO_CORSA','35.00',randomUUID()),
    '23514',
    'WALLET_REFUND_DEBIT_NOT_FOUND'
  );

  pass('Rimborso senza addebito bloccato');

  await reject(
    ()=>movement(other,'RIMBORSO_CORSA','35.00',ref),
    '23514',
    'WALLET_REFUND_OWNER_CONFLICT'
  );

  pass('Rimborso a utente diverso bloccato');

  await reject(
    ()=>movement(user,'RIMBORSO_CORSA','36.00',ref),
    '23514',
    'WALLET_REFUND_AMOUNT_CONFLICT'
  );

  pass('Rimborso superiore bloccato');

  await reject(
    ()=>movement(user,'RIMBORSO_CORSA','34.00',ref),
    '23514',
    'WALLET_REFUND_AMOUNT_CONFLICT'
  );

  pass('Rimborso inferiore bloccato');

  assert.equal(await balance(user),6500);

  pass('Saldo invariato dopo tentativi non validi');

  await movement(user,'RIMBORSO_CORSA','35.00',ref);

  assert.equal(await balance(user),10000);

  pass('Rimborso integrale eseguito');

  await reject(
    ()=>movement(user,'RIMBORSO_CORSA','35.00',ref),
    '23505'
  );

  pass('Doppio rimborso bloccato');

  await reject(
    ()=>movement(user,'pagamento_corsa','10.00',randomUUID()),
    '23514'
  );

  pass('Addebito positivo bloccato');

  await reject(
    ()=>movement(user,'pagamento_corsa','-10.00',null),
    '23514'
  );

  pass('Addebito senza riferimento bloccato');

  assert.equal(await balance(user),10000);
  assert.equal(await balance(other),0);

  pass('Saldi finali coerenti');

  const rows=(await c.query(`
    SELECT tipo,count(*) AS totale
    FROM public.transazioni_wallet
    WHERE riferimento_id=$1
    GROUP BY tipo
  `,[ref])).rows;

  assert.equal(rows.length,2);

  for(const row of rows){
    assert.equal(Number(row.totale),1);
  }

  pass('Un solo addebito e un solo rimborso');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli PostgreSQL verificati');

  assert.equal(passed,17);

  console.log('RISULTATO '+passed+'/17 PASS');

}finally{

  try{

    if(transaction){
      await c.query('ROLLBACK');
      console.log('ROLLBACK ESEGUITO');
    }

  }finally{
    await c.end();
  }

}
