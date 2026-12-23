import fs from 'node:fs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import dotenv from 'dotenv';
import pg from 'pg';

import {
  lockActiveAccountTx,
  lockCommercialAccountTx
} from '../services/auth/active-account-lock.service.js';

import {
  prepareWalletRechargeTx
} from '../services/payments/wallet-recharge-lifecycle.service.js';

import {
  getWalletBalance
} from '../services/payments/wallet-balance.service.js';

const env=dotenv.parse(
  fs.readFileSync('.env.guard-test')
);

const url=new URL(env.DATABASE_URL);

assert.equal(url.hostname,'127.0.0.1');

url.pathname='/turentu_rc1_production_clone';

const db=new pg.Client({
  connectionString:url.toString()
});

let passed=0;

function pass(label){
  passed++;
  console.log('[PASS]',label);
}

async function denied(operation,code){
  await assert.rejects(
    operation,
    error=>error.code===code
  );
}

async function createUser(environment){

  const {rows:[user]}=await db.query(`
    INSERT INTO public.utente (
      nome,email,tipo,password,
      ambiente_operativo
    )
    VALUES ($1,$2,$3,$4,$5)
    RETURNING id
  `,[
    'RC3 FINANCIAL TEST',
    'rc3-'+randomUUID()+'@example.invalid',
    'cliente',
    'ACCOUNT_TEST_NO_LOGIN',
    environment
  ]);

  return Number(user.id);
}

try{

  await db.connect();

  const {rows:[identity]}=await db.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `);

  assert.equal(
    identity.db,
    'turentu_rc1_production_clone'
  );

  assert.equal(identity.host,'127.0.0.1');

  pass('Database locale isolato');

  await db.query(
    'BEGIN ISOLATION LEVEL READ COMMITTED'
  );

  await db.query(
    "SET LOCAL lock_timeout='5s'"
  );

  await db.query(
    "SET LOCAL statement_timeout='15s'"
  );

  const {rows:[historical]}=await db.query(`
    SELECT id,ambiente_operativo,eliminato_il
    FROM public.utente
    WHERE id=101
  `);

  assert.equal(
    historical.ambiente_operativo,'test'
  );

  assert.equal(historical.eliminato_il,null);

  pass('Account storico 101 classificato TEST');

  const before=await getWalletBalance(db,101);

  assert.equal(before.balanceCents,7600);

  pass('Saldo storico 76 EUR preservato');

  await denied(
    ()=>lockCommercialAccountTx(db,101),
    'ACCOUNT_COMMERCIAL_DISABLED'
  );

  pass('Credito storico TEST non autorizzato dal guard');

  await denied(
    ()=>prepareWalletRechargeTx(db,{
      userId:101,
      key:randomUUID(),
      amountCents:2000
    }),
    'ACCOUNT_COMMERCIAL_DISABLED'
  );

  pass('Nuova ricarica account TEST respinta');

  await denied(
    ()=>lockCommercialAccountTx(db,10),
    'ACCOUNT_UNAVAILABLE'
  );

  pass('Account eliminato respinto');

  const active=await lockActiveAccountTx(db,101);

  assert.equal(Number(active.id),101);

  pass('Accesso interno per riconciliazione preservato');

  const production=await createUser('produzione');
  const ordinary=await createUser('non_classificato');
  const test=await createUser('test');

  pass('Tre account sintetici creati');

  const prodAccount=await lockCommercialAccountTx(
    db,production
  );

  assert.equal(
    prodAccount.ambiente_operativo,'produzione'
  );

  pass('Account produzione autorizzato');

  const ordinaryAccount=await lockCommercialAccountTx(
    db,ordinary
  );

  assert.equal(
    ordinaryAccount.ambiente_operativo,
    'non_classificato'
  );

  pass('Nuovo cliente ordinario autorizzato');

  await denied(
    ()=>lockCommercialAccountTx(db,test),
    'ACCOUNT_COMMERCIAL_DISABLED'
  );

  pass('Account sintetico TEST respinto');

  const key=randomUUID();

  const recharge=await prepareWalletRechargeTx(
    db,{
      userId:production,
      key,
      amountCents:2000
    }
  );

  assert.equal(recharge.replay,false);

  assert.equal(
    Number(recharge.record.importo_cents),2000
  );

  pass('Preparazione ricarica produzione autorizzata');

  const replay=await prepareWalletRechargeTx(
    db,{
      userId:production,
      key,
      amountCents:2000
    }
  );

  assert.equal(replay.replay,true);

  assert.equal(
    replay.record.id,recharge.record.id
  );

  pass('Idempotenza ricarica preservata');

  const ordinaryRecharge=
    await prepareWalletRechargeTx(db,{
      userId:ordinary,
      key:randomUUID(),
      amountCents:2000
    });

  assert.equal(ordinaryRecharge.replay,false);

  pass('Ricarica cliente ordinario autorizzata');

  const {rows:[blocked]}=await db.query(`
    SELECT COUNT(*) AS totale
    FROM public.wallet_ricariche
    WHERE utente_id IN ($1,$2)
  `,[101,test]);

  assert.equal(Number(blocked.totale),0);

  pass('Nessuna ricarica creata per account TEST');

  const after=await getWalletBalance(db,101);

  assert.deepEqual(after,before);

  pass('Saldo storico invariato');

  await db.query('ROLLBACK');

  console.log('\n===== RISULTATO RC3 =====');
  console.log('TEST PASS:',passed);
  console.log('ROLLBACK INTEGRALE');
  console.log('STRIPE NON CONTATTATO');
  console.log('PRODUZIONE NON MODIFICATA');

}catch(error){

  await db.query('ROLLBACK').catch(()=>{});

  console.error('[FAIL]',error.message);

  process.exitCode=1;

}finally{
  await db.end();
}
