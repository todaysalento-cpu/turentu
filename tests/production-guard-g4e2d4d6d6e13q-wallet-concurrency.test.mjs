
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';

import {
  creditWalletRecharge
} from '../services/payments/wallet-recharge.service.js';

import {
  getWalletBalance
} from '../services/payments/wallet-balance.service.js';

const url = new URL(process.env.DATABASE_URL);

assert.equal(url.hostname,'127.0.0.1');

url.pathname = '/turentu_wallet_concurrency_test';

const makeClient = () => new pg.Client({
  connectionString:url.toString(),
  ssl:false
});

const c = makeClient();
const a = makeClient();
const b = makeClient();

let passed = 0;

const pass = name => {
  passed++;
  console.log('PASS '+passed+' - '+name);
};

const ref = () =>
  'pi_test_wallet_concurrency_'+
  randomUUID().replaceAll('-','');

async function begin(client){

  await client.query(
    'BEGIN ISOLATION LEVEL READ COMMITTED'
  );

  await client.query(
    "SET LOCAL lock_timeout='1500ms'"
  );

  await client.query(
    "SET LOCAL statement_timeout='10s'"
  );

}

async function commit(client){

  await client.query(
    'SET CONSTRAINTS ALL IMMEDIATE'
  );

  const r = await client.query('COMMIT');

  assert.equal(r.command,'COMMIT');

}

async function rollback(client){

  await client.query('ROLLBACK');

}

async function createUser(){

  return Number((await c.query(`
    INSERT INTO public.utente
      (nome,email,tipo,password,ambiente_operativo)
    VALUES ($1,$2,'cliente','test-disabled','test')
    RETURNING id
  `,[
    'WALLET CONCURRENCY TEST',
    randomUUID()+'@example.invalid'
  ])).rows[0].id);

}

async function createLegacy(){

  return (await c.query(`
    INSERT INTO public.pagamenti
      (importo,currency,stato,tipo_corsa)
    VALUES (50,'eur','pendente','condivisa')
    RETURNING id
  `)).rows[0].id;

}

async function createAr(user){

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

}

function credit(client,user,pi){

  return creditWalletRecharge(client,{
    id:pi,
    status:'succeeded',
    currency:'eur',
    amount:5000,
    amount_received:5000,
    metadata:{
      tipo:'RICARICA_WALLET',
      clienteId:String(user)
    }
  },user);

}

function bindLegacy(client,id,pi){

  return client.query(`
    UPDATE public.pagamenti
    SET stripe_payment_intent=$2
    WHERE id=$1
  `,[id,pi]);

}

function bindAr(client,id,pi){

  return client.query(`
    UPDATE public.ar_pagamenti
    SET stripe_payment_intent=$2
    WHERE id=$1
  `,[id,pi]);

}

async function owner(pi){

  return (await c.query(`
    SELECT owner_type,owner_id
    FROM public.stripe_payment_intent_registry
    WHERE payment_intent_id=$1
  `,[pi])).rows[0];

}

async function balance(user){

  return (await getWalletBalance(c,user))
    .balanceCents;

}

async function walletCount(pi){

  return Number((await c.query(`
    SELECT count(*) AS n
    FROM public.transazioni_wallet
    WHERE riferimento_id=$1
      AND tipo='RICARICA_WALLET'
  `,[pi])).rows[0].n);

}

async function countRegistry(){

  return Number((await c.query(`
    SELECT count(*) AS n
    FROM public.stripe_payment_intent_registry
  `)).rows[0].n);

}

async function expectTimeout(operation,name){

  await assert.rejects(
    operation,
    e=>e.code==='55P03'
  );

  pass(name+' - attesa concorrente protetta');

  await rollback(b);

}

async function expectConflict(operation,name){

  await begin(b);

  try {

    await assert.rejects(
      operation,
      e=>e.code==='23505' &&
         e.message==='GLOBAL_PI_OWNER_CONFLICT'
    );

    pass(name+' - collisione bloccata');

  } finally {

    await rollback(b);

  }

}

try {

  await Promise.all([
    c.connect(),a.connect(),b.connect()
  ]);

  for(const client of [c,a,b]){

    const d = (await client.query(`
      SELECT current_database() AS db,
             host(inet_server_addr()) AS host
    `)).rows[0];

    assert.equal(
      d.db,'turentu_wallet_concurrency_test'
    );

    assert.equal(d.host,'127.0.0.1');

  }

  pass('Tre connessioni locali verificate');

  const triggers = await c.query(`
    SELECT tgname,tgenabled
    FROM pg_trigger
    WHERE NOT tgisinternal
      AND tgname LIKE 'global_pi_%'
  `);

  assert.equal(triggers.rowCount,6);

  assert.ok(
    triggers.rows.every(r=>r.tgenabled==='O')
  );

  pass('Migrazione 124 consolidata');

  const baseline = await countRegistry();

  const user = await createUser();
  const other = await createUser();

  assert.equal(await balance(user),0);
  assert.equal(await balance(other),0);

  pass('Saldi iniziali zero');

  // WALLET CONTRO LEGACY E A/R
  // Entrambe le direzioni, COMMIT e ROLLBACK.

  let expectedBalance = 0;
  let expectedRegistry = baseline;

  for(const type of ['legacy','ar']){

    for(const walletFirst of [true,false]){

      for(const firstCommits of [true,false]){

        const pi = ref();

        const id = type==='legacy'
          ? await createLegacy()
          : await createAr(user);

        const bind = type==='legacy'
          ? bindLegacy
          : bindAr;

        const first = walletFirst
          ? ()=>credit(a,user,pi)
          : ()=>bind(a,id,pi);

        const second = walletFirst
          ? ()=>bind(b,id,pi)
          : ()=>credit(b,user,pi);

        const label =
          type+' / '+
          (walletFirst?'Wallet primo':'Viaggio primo')+
          ' / '+
          (firstCommits?'COMMIT':'ROLLBACK');

        await begin(a);

        await first();

        await begin(b);

        await expectTimeout(second,label);

        if(firstCommits){

          await commit(a);

          await expectConflict(second,label);

        } else {

          await rollback(a);

          await begin(b);

          await second();

          await commit(b);

          pass(label+' - riferimento liberato');

        }

        const walletWins =
          firstCommits ? walletFirst : !walletFirst;

        const expectedOwner =
          walletWins ? 'wallet' : type;

        assert.equal(
          (await owner(pi)).owner_type,
          expectedOwner
        );

        assert.equal(
          await walletCount(pi),
          walletWins?1:0
        );

        if(walletWins)
          expectedBalance+=5000;

        expectedRegistry++;

        assert.equal(
          await balance(user),
          expectedBalance
        );

        pass(label+' - proprietario e saldo corretti');

      }

    }

  }

  // WALLET CONTRO WALLET: STESSO UTENTE

  {

    const pi = ref();

    await begin(a);

    const first = await credit(a,user,pi);

    await begin(b);

    await expectTimeout(
      ()=>credit(b,user,pi),
      'Wallet/Wallet stesso utente'
    );

    await commit(a);

    await begin(b);

    const replay = await credit(b,user,pi);

    await commit(b);

    assert.equal(replay.alreadyCredited,true);

    assert.equal(
      replay.transactionId,
      first.transactionId
    );

    assert.equal(await walletCount(pi),1);

    expectedBalance+=5000;
    expectedRegistry++;

    assert.equal(
      await balance(user),
      expectedBalance
    );

    pass('Ricarica concorrente idempotente');

  }

  // WALLET CONTRO WALLET: UTENTI DIFFERENTI

  {

    const pi = ref();

    await begin(a);

    await credit(a,user,pi);

    await begin(b);

    await expectTimeout(
      ()=>credit(b,other,pi),
      'Wallet/Wallet utenti differenti'
    );

    await commit(a);

    await begin(b);

    try {

      await assert.rejects(
        ()=>credit(b,other,pi),
        e=>e.code==='RECHARGE_OWNERSHIP_CONFLICT'
      );

      pass('Ricarica intestata ad altro utente bloccata');

    } finally {

      await rollback(b);

    }

    expectedBalance+=5000;
    expectedRegistry++;

    assert.equal(await walletCount(pi),1);
    assert.equal(await balance(other),0);

    assert.equal(
      await balance(user),
      expectedBalance
    );

    pass('Nessun accredito al secondo utente');

  }

  // WALLET CONTRO WALLET: ROLLBACK

  {

    const pi = ref();

    await begin(a);

    await credit(a,user,pi);

    await begin(b);

    await expectTimeout(
      ()=>credit(b,other,pi),
      'Wallet/Wallet rollback'
    );

    await rollback(a);

    await begin(b);

    await credit(b,other,pi);

    await commit(b);

    expectedRegistry++;

    assert.equal(await walletCount(pi),1);
    assert.equal(await balance(other),5000);

    assert.equal(
      await balance(user),
      expectedBalance
    );

    pass('Rollback libera riferimento senza doppio accredito');

  }

  // VERIFICHE FINALI

  assert.equal(
    await countRegistry(),
    expectedRegistry
  );

  pass('Numero registrazioni globali esatto');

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

  assert.equal(
    Number(collisions.rows[0].n),0
  );

  pass('Zero collisioni finanziarie residue');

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

  pass('Zero ricariche Stripe non registrate');

  assert.equal(passed,37);

  console.log('RISULTATO '+passed+'/37 PASS');

  console.log('FIXTURE SINTETICHE LOCALI CONSERVATE');

} finally {

  await Promise.allSettled([
    rollback(a),rollback(b),rollback(c)
  ]);

  await Promise.allSettled([
    a.end(),b.end(),c.end()
  ]);

}
