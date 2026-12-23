
import fs from 'node:fs';
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';

import {
  creditWalletRecharge
} from '../services/payments/wallet-recharge.service.js';

import {
  getWalletBalance
} from '../services/payments/wallet-balance.service.js';

const u = new URL(process.env.DATABASE_URL);

if(u.hostname !== '127.0.0.1')
  throw Error('DATABASE NON LOCALE');

u.pathname = '/turentu_wallet_concurrency_test';

const c = new pg.Client({
  connectionString:u.toString(),
  ssl:false
});

let passed = 0;
let transaction = false;

const pass = name => {
  passed++;
  console.log('PASS '+passed+' - '+name);
};

const pi = () =>
  'pi_test_wallet_registry_'+
  randomUUID().replaceAll('-','');

const reject = async(fn,code,message,name) => {

  await c.query('SAVEPOINT wallet_test');

  try {

    await assert.rejects(
      fn,
      e => e.code === code &&
        (!message || e.message === message)
    );

    pass(name);

  } finally {

    await c.query('ROLLBACK TO SAVEPOINT wallet_test');
    await c.query('RELEASE SAVEPOINT wallet_test');

  }

};

try {

  await c.connect();

  const d = (await c.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `)).rows[0];

  assert.equal(d.db,'turentu_wallet_concurrency_test');
  assert.equal(d.host,'127.0.0.1');

  pass('Database locale verificato');

  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');

  transaction = true;

  const raw = fs.readFileSync(
    'migrations/124_global_wallet_payment_registry.sql',
    'utf8'
  );

  assert.ok(
    raw.includes('GLOBAL WALLET PAYMENT REGISTRY V3')
  );

  await c.query(
    raw.replace(/^\s*BEGIN\s*;/i,'')
       .replace(/COMMIT\s*;\s*$/i,'')
  );

  pass('Migrazione 124 V3 temporanea installata');

  const triggers = await c.query(`
    SELECT tgname,tgenabled
    FROM pg_trigger
    WHERE NOT tgisinternal
      AND tgname LIKE 'global_pi_%'
  `);

  assert.equal(triggers.rowCount,6);
  assert.ok(triggers.rows.every(r=>r.tgenabled==='O'));

  pass('Sei trigger Global Registry attivi');

  const registry = async ref => (
    await c.query(`
      SELECT owner_type,owner_id
      FROM public.stripe_payment_intent_registry
      WHERE payment_intent_id=$1
    `,[ref])
  ).rows[0];

  const registryCount = async () => Number((
    await c.query(`
      SELECT count(*) AS n
      FROM public.stripe_payment_intent_registry
    `)
  ).rows[0].n);

  const baseline = await registryCount();

  const historical = await c.query(`
    SELECT owner_id
    FROM public.stripe_payment_intent_registry
    WHERE owner_type='wallet'
      AND owner_id=ANY($1::text[])
  `,[['125','126','129','130']]);

  assert.equal(historical.rowCount,4);

  pass('Quattro fixture storiche registrate');

  const createUser = async environment => Number((
    await c.query(`
      INSERT INTO public.utente
        (nome,email,tipo,password,ambiente_operativo)
      VALUES ($1,$2,$3,$4,$5)
      RETURNING id
    `,[
      'WALLET REGISTRY TEST',
      randomUUID()+'@example.invalid',
      'cliente',
      'test-disabled',
      environment
    ])
  ).rows[0].id);

  const user = await createUser('test');
  const productionUser = await createUser('produzione');

  const intent = (ref,id=user,amount=5000) => ({
    id:ref,
    status:'succeeded',
    currency:'eur',
    amount,
    amount_received:amount,
    metadata:{
      tipo:'RICARICA_WALLET',
      clienteId:String(id)
    }
  });

  const credit = (ref,id=user,amount=5000) =>
    creditWalletRecharge(
      c,intent(ref,id,amount),id
    );

  const legacy = async ref => (
    await c.query(`
      INSERT INTO public.pagamenti
        (importo,currency,stato,tipo_corsa,
         stripe_payment_intent)
      VALUES (50,'eur','pendente','condivisa',$1)
      RETURNING id
    `,[ref])
  ).rows[0].id;

  const createAr = async () => {

    const gid = randomUUID();

    await c.query(`
      INSERT INTO public.ar_gruppi
        (id,cliente_id,expires_at,
         prezzo_andata_cents,prezzo_ritorno_cents,
         andata_tipo,ritorno_tipo)
      VALUES ($1,$2,$3,2500,2500,
              'condivisa','condivisa')
    `,[gid,user,new Date(Date.now()+3600000)]);

    return (await c.query(`
      INSERT INTO public.ar_pagamenti
        (ar_group_id,cliente_id,metodo,
         importo_autorizzabile_cents)
      VALUES ($1,$2,'stripe',5000)
      RETURNING id
    `,[gid,user])).rows[0].id;

  };

  const bindAr = (id,ref) => c.query(`
    UPDATE public.ar_pagamenti
    SET stripe_payment_intent=$2
    WHERE id=$1
  `,[id,ref]);

  const walletRows = async ref => Number((
    await c.query(`
      SELECT count(*) AS n
      FROM public.transazioni_wallet
      WHERE riferimento_id=$1
    `,[ref])
  ).rows[0].n);

  const balance = async () =>
    (await getWalletBalance(c,user)).balanceCents;

  assert.equal(await balance(),0);

  pass('Saldo iniziale fixture zero');

  // RICARICA E IDEMPOTENZA

  const walletPi = pi();

  const first = await credit(walletPi);

  assert.equal(first.success,true);
  assert.equal(first.alreadyCredited,false);

  pass('Ricarica Wallet eseguita');

  const owner = await registry(walletPi);

  assert.equal(owner.owner_type,'wallet');
  assert.equal(owner.owner_id,String(first.transactionId));

  pass('Proprietario Wallet registrato correttamente');

  assert.equal(await balance(),5000);

  pass('Saldo Wallet incrementato di 50 euro');

  const repeated = await credit(walletPi);

  assert.equal(repeated.alreadyCredited,true);
  assert.equal(repeated.transactionId,first.transactionId);
  assert.equal(await balance(),5000);
  assert.equal(await walletRows(walletPi),1);

  pass('Ricarica ripetuta idempotente');

  // WALLET CONTRO LEGACY

  await reject(
    ()=>legacy(walletPi),
    '23505',
    'GLOBAL_PI_OWNER_CONFLICT',
    'Payment Intent Wallet non riutilizzabile in legacy'
  );

  const legacyPi = pi();

  const legacyId = await legacy(legacyPi);

  assert.equal(
    (await registry(legacyPi)).owner_id,
    String(legacyId)
  );

  pass('Pagamento legacy registrato');

  await reject(
    ()=>credit(legacyPi),
    '23505',
    'GLOBAL_PI_OWNER_CONFLICT',
    'Payment Intent legacy non riutilizzabile nel Wallet'
  );

  assert.equal(await walletRows(legacyPi),0);
  assert.equal(await balance(),5000);

  pass('Collisione legacy non genera accredito');

  // WALLET CONTRO A/R

  const ar1 = await createAr();

  await reject(
    ()=>bindAr(ar1,walletPi),
    '23505',
    'GLOBAL_PI_OWNER_CONFLICT',
    'Payment Intent Wallet non riutilizzabile in A/R'
  );

  const arPi = pi();
  const ar2 = await createAr();

  await bindAr(ar2,arPi);

  assert.equal((await registry(arPi)).owner_type,'ar');

  pass('Payment Intent A/R registrato');

  await reject(
    ()=>credit(arPi),
    '23505',
    'GLOBAL_PI_OWNER_CONFLICT',
    'Payment Intent A/R non riutilizzabile nel Wallet'
  );

  assert.equal(await walletRows(arPi),0);
  assert.equal(await balance(),5000);

  pass('Collisione A/R non genera accredito');

  // COMPATIBILITA SINTETICA

  const synthetic = 'pi_test_'+randomUUID();

  await credit(synthetic);

  assert.equal(
    (await registry(synthetic)).owner_type,
    'wallet'
  );

  pass('UUID sintetico utente test consentito');

  const invalidSynthetic = 'pi_test_'+randomUUID();

  await reject(
    ()=>credit(invalidSynthetic,productionUser),
    '23514',
    'GLOBAL_PI_INVALID_WALLET_REFERENCE',
    'UUID sintetico utente produzione bloccato'
  );

  await reject(
    ()=>credit('pi_invalid-'+randomUUID()),
    '23514',
    'GLOBAL_PI_INVALID_WALLET_REFERENCE',
    'Formato anomalo non autorizzato bloccato'
  );

  await reject(
    ()=>legacy(synthetic),
    '23514',
    'GLOBAL_PI_INVALID_REFERENCE',
    'UUID sintetico Wallet vietato in legacy'
  );

  await reject(
    ()=>bindAr(ar1,synthetic),
    '23514',
    'GLOBAL_PI_INVALID_REFERENCE',
    'UUID sintetico Wallet vietato in A/R'
  );

  // MOVIMENTI INTERNI

  const internalRef = randomUUID();

  await c.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id,importo,tipo,riferimento_id)
    VALUES ($1,20,'RICARICA_WALLET',$2)
  `,[user,internalRef]);

  assert.equal(await registry(internalRef),undefined);

  pass('Riferimento interno escluso dal registro Stripe');

  // PROPRIETARI FALSI

  await reject(
    ()=>c.query(`
      INSERT INTO public.stripe_payment_intent_registry
        (payment_intent_id,owner_type,owner_id)
      VALUES ($1,'wallet','999999999')
    `,[pi()]),
    '23514',
    'GLOBAL_PI_WALLET_OWNER_NOT_FOUND',
    'Proprietario Wallet inesistente bloccato'
  );

  // INTEGRITA FINALE

  assert.equal(await balance(),12000);

  pass('Saldo finale esatto: 120 euro');

  assert.equal(await registryCount(),baseline+4);

  pass('Quattro sole nuove registrazioni finanziarie');

  const collisions = await c.query(`
    SELECT count(*) AS n
    FROM public.transazioni_wallet t
    JOIN public.stripe_payment_intent_registry r
      ON r.payment_intent_id=t.riferimento_id
    WHERE t.tipo='RICARICA_WALLET'
      AND (
        r.owner_type <> 'wallet'
        OR r.owner_id <> t.id::text
      )
  `);

  assert.equal(Number(collisions.rows[0].n),0);

  pass('Zero collisioni Wallet con altri proprietari');

  const missing = await c.query(`
    SELECT count(*) AS n
    FROM public.transazioni_wallet t
    WHERE t.tipo='RICARICA_WALLET'
      AND public.global_pi_wallet_reference_valid(
        t.riferimento_id,t.utente_id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.stripe_payment_intent_registry r
        WHERE r.payment_intent_id=t.riferimento_id
          AND r.owner_type='wallet'
          AND r.owner_id=t.id::text
      )
  `);

  assert.equal(Number(missing.rows[0].n),0);

  pass('Zero ricariche Stripe ammissibili non registrate');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Tutti i vincoli differiti verificati');

  assert.equal(passed,29);

  console.log('RISULTATO '+passed+'/29 PASS');

} finally {

  try {

    if(transaction){

      await c.query('ROLLBACK');

      console.log('ROLLBACK ESEGUITO');

    }

  } finally {

    await c.end();

  }

}
