
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';

import {
  reconcileWalletRecharge,
  classifyWalletRegistryError
} from '../services/payments/wallet-reconciliation.service.js';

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

function ref(){
  return 'pi_test_reconciliation_'+
    randomUUID().replaceAll('-','');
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

  await c.query("SET LOCAL lock_timeout='5s'");
  await c.query("SET LOCAL statement_timeout='15s'");

  const user=Number((await c.query(`
    INSERT INTO public.utente
      (nome,email,tipo,password,ambiente_operativo)
    VALUES ($1,$2,'cliente','test-disabled','test')
    RETURNING id
  `,[
    'WALLET RECONCILIATION TEST',
    randomUUID()+'@example.invalid'
  ])).rows[0].id);

  const intent=id=>({
    id,
    status:'succeeded',
    currency:'eur',
    amount:5000,
    amount_received:5000,
    metadata:{
      tipo:'RICARICA_WALLET',
      clienteId:String(user)
    }
  });

  const balance=async()=>
    (await getWalletBalance(c,user)).balanceCents;

  const anomaly=async(id,code)=>
    (await c.query(`
      SELECT id,status,occurrences
      FROM public.stripe_reconciliation_anomalies
      WHERE payment_intent_id=$1
        AND anomaly_code=$2
    `,[id,code])).rows[0];

  assert.equal(await balance(),0);

  pass('Saldo iniziale zero');

  const valid=ref();

  const first=await reconcileWalletRecharge(
    c,intent(valid)
  );

  assert.equal(first.status,'credited');
  assert.equal(await balance(),5000);

  pass('Ricarica riconciliata correttamente');

  const replay=await reconcileWalletRecharge(
    c,intent(valid)
  );

  assert.equal(replay.status,'already_credited');
  assert.equal(await balance(),5000);

  pass('Replay webhook idempotente');

  const legacy=ref();

  await c.query(`
    INSERT INTO public.pagamenti
      (importo,currency,stato,tipo_corsa,
       stripe_payment_intent)
    VALUES (50,'eur','pendente','condivisa',$1)
  `,[legacy]);

  const conflict=await reconcileWalletRecharge(
    c,intent(legacy)
  );

  assert.equal(conflict.status,'anomaly');
  assert.equal(conflict.code,'GLOBAL_PI_OWNER_CONFLICT');

  pass('Collisione legacy riconciliata');

  const a1=await anomaly(
    legacy,'GLOBAL_PI_OWNER_CONFLICT'
  );

  assert.ok(a1);
  assert.equal(Number(a1.occurrences),1);

  pass('Anomalia finanziaria registrata');

  assert.equal(await balance(),5000);

  pass('Collisione senza incremento del saldo');

  await reconcileWalletRecharge(c,intent(legacy));

  const a2=await anomaly(
    legacy,'GLOBAL_PI_OWNER_CONFLICT'
  );

  assert.equal(a2.id,a1.id);
  assert.equal(Number(a2.occurrences),2);

  pass('Replay anomalia senza duplicazione');

  const gid=randomUUID();

  await c.query(`
    INSERT INTO public.ar_gruppi
      (id,cliente_id,expires_at,
       prezzo_andata_cents,prezzo_ritorno_cents,
       andata_tipo,ritorno_tipo)
    VALUES ($1,$2,$3,2500,2500,
            'condivisa','condivisa')
  `,[gid,user,new Date(Date.now()+3600000)]);

  const arId=(await c.query(`
    INSERT INTO public.ar_pagamenti
      (ar_group_id,cliente_id,metodo,
       importo_autorizzabile_cents)
    VALUES ($1,$2,'stripe',5000)
    RETURNING id
  `,[gid,user])).rows[0].id;

  const arPi=ref();

  await c.query(`
    UPDATE public.ar_pagamenti
    SET stripe_payment_intent=$2
    WHERE id=$1
  `,[arId,arPi]);

  const arConflict=await reconcileWalletRecharge(
    c,intent(arPi)
  );

  assert.equal(arConflict.status,'anomaly');
  assert.equal(arConflict.code,'GLOBAL_PI_OWNER_CONFLICT');

  pass('Collisione A/R riconciliata');

  assert.ok(await anomaly(
    arPi,'GLOBAL_PI_OWNER_CONFLICT'
  ));

  pass('Anomalia A/R registrata');

  const malformed='pi_invalid-'+randomUUID();

  const invalid=await reconcileWalletRecharge(
    c,intent(malformed)
  );

  assert.equal(invalid.status,'anomaly');
  assert.equal(
    invalid.code,
    'GLOBAL_PI_INVALID_WALLET_REFERENCE'
  );

  pass('Riferimento non valido riconciliato');

  assert.ok(await anomaly(
    malformed,'GLOBAL_PI_INVALID_WALLET_REFERENCE'
  ));

  pass('Anomalia riferimento registrata');

  for(const code of ['55P03','40P01','40001']){

    assert.equal(
      classifyWalletRegistryError({code}),
      null
    );

    pass('Errore transitorio '+code+' non classificato come anomalia');

  }

  assert.equal(
    classifyWalletRegistryError({
      code:'23505',
      message:'UNRELATED_UNIQUE_VIOLATION'
    }),
    null
  );

  pass('Violazione SQL sconosciuta non mascherata');

  assert.equal(
    classifyWalletRegistryError({
      code:'23514',
      message:'GLOBAL_PI_INVALID_WALLET_AMOUNT'
    }),
    'GLOBAL_PI_INVALID_WALLET_AMOUNT'
  );

  pass('Classificazione importo Wallet non valido');

  assert.equal(await balance(),5000);

  pass('Saldo finale coerente');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli PostgreSQL verificati');

  assert.equal(passed,19);

  console.log('RISULTATO '+passed+'/19 PASS');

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
