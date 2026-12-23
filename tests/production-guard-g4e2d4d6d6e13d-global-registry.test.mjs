
import fs from 'node:fs';
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';

const u = new URL(process.env.DATABASE_URL);

if(u.hostname !== '127.0.0.1')
  throw Error('DATABASE NON LOCALE');

u.pathname = '/turentu_wallet_concurrency_test';

const c = new pg.Client({
  connectionString:u.toString(),
  ssl:false
});

let passed = 0;

const pass = name => {
  passed++;
  console.log('PASS '+passed+' - '+name);
};

const intent = () =>
  'pi_test_registry_'+randomUUID().replaceAll('-','');

await c.connect();

try {

  const d = (await c.query(
    'SELECT current_database() AS db,host(inet_server_addr()) AS host'
  )).rows[0];

  assert.equal(d.db,'turentu_wallet_concurrency_test');
  assert.equal(d.host,'127.0.0.1');

  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');

  const migration = fs.readFileSync(
    'migrations/123_global_payment_intent_registry.sql',
    'utf8'
  ).replace(/^\s*BEGIN\s*;/i,'')
   .replace(/COMMIT\s*;\s*$/i,'');

  await c.query(migration);

  pass('Migrazione 123 installata temporaneamente');

  const triggers = await c.query(`
    SELECT tgname,tgenabled
    FROM pg_trigger
    WHERE NOT tgisinternal
      AND tgname LIKE 'global_pi_%'
  `);

  assert.equal(triggers.rowCount,5);
  assert.ok(triggers.rows.every(r=>r.tgenabled==='O'));

  pass('Cinque trigger attivi');

  const registry = async pi => (
    await c.query(`
      SELECT *
      FROM public.stripe_payment_intent_registry
      WHERE payment_intent_id=$1
    `,[pi])
  ).rows[0];

  const count = async () => Number((
    await c.query(`
      SELECT count(*) AS n
      FROM public.stripe_payment_intent_registry
    `)
  ).rows[0].n);

  const baseline = await count();

  const expected = Number((await c.query(`
    SELECT
      (SELECT count(*) FROM public.pagamenti
       WHERE stripe_payment_intent ~ '^pi_[A-Za-z0-9_]+$')
      +
      (SELECT count(*) FROM public.ar_pagamenti
       WHERE stripe_payment_intent IS NOT NULL)
      AS n
  `)).rows[0].n);

  assert.equal(baseline,expected);

  pass('Backfill completo');

  const reject = async (fn,code,message,name) => {

    await c.query('SAVEPOINT registry_test');

    try {

      await assert.rejects(
        fn,
        e=>e.code===code && e.message===message
      );

      pass(name);

    } finally {

      await c.query('ROLLBACK TO SAVEPOINT registry_test');
      await c.query('RELEASE SAVEPOINT registry_test');

    }

  };

  const createUser = async () => Number((
    await c.query(`
      INSERT INTO public.utente
        (nome,email,tipo,password,ambiente_operativo)
      VALUES ($1,$2,$3,$4,$5)
      RETURNING id
    `,[
      'GLOBAL REGISTRY TEST',
      randomUUID()+'@example.invalid',
      'cliente',
      'test-disabled',
      'test'
    ])
  ).rows[0].id);

  const user = await createUser();

  const createLegacy = async pi => (
    await c.query(`
      INSERT INTO public.pagamenti
        (importo,currency,stato,tipo_corsa,stripe_payment_intent)
      VALUES (60,'eur','pendente','condivisa',$1)
      RETURNING id
    `,[pi])
  ).rows[0].id;

  const createAr = async () => {

    const gid = randomUUID();

    await c.query(`
      INSERT INTO public.ar_gruppi
        (id,cliente_id,expires_at,
         prezzo_andata_cents,prezzo_ritorno_cents,
         andata_tipo,ritorno_tipo)
      VALUES ($1,$2,$3,6000,6000,'condivisa','condivisa')
    `,[gid,user,new Date(Date.now()+3600000)]);

    return (await c.query(`
      INSERT INTO public.ar_pagamenti
        (ar_group_id,cliente_id,metodo,
         importo_autorizzabile_cents)
      VALUES ($1,$2,'stripe',12000)
      RETURNING id
    `,[gid,user])).rows[0].id;

  };

  const bindAr = (id,pi) => c.query(`
    UPDATE public.ar_pagamenti
    SET stripe_payment_intent=$2
    WHERE id=$1
  `,[id,pi]);

  // Registrazione legacy.

  const pi1 = intent();
  const legacy1 = await createLegacy(pi1);

  let r = await registry(pi1);

  assert.equal(r.owner_type,'legacy');
  assert.equal(r.owner_id,String(legacy1));

  pass('Registrazione automatica legacy');

  // Registrazione A/R.

  const ar1 = await createAr();
  const pi2 = intent();

  await bindAr(ar1,pi2);

  r = await registry(pi2);

  assert.equal(r.owner_type,'ar');
  assert.equal(r.owner_id,String(ar1));

  pass('Registrazione automatica A/R');

  // Collisioni trasversali.

  const ar2 = await createAr();

  await reject(
    ()=>bindAr(ar2,pi1),
    '23505',
    'GLOBAL_PI_OWNER_CONFLICT',
    'Collisione legacy verso A/R bloccata'
  );

  await reject(
    ()=>createLegacy(pi2),
    '23505',
    'GLOBAL_PI_OWNER_CONFLICT',
    'Collisione A/R verso legacy bloccata'
  );

  // Ripetizione identica.

  await bindAr(ar1,pi2);

  assert.equal((await registry(pi2)).owner_id,String(ar1));

  pass('Associazione A/R identica consentita');

  // Compatibilita UPSERT.

  const upsert = await c.query(`
    INSERT INTO public.pagamenti
      (importo,currency,stato,tipo_corsa,stripe_payment_intent)
    VALUES (60,'eur','pendente','condivisa',$1)
    ON CONFLICT (stripe_payment_intent)
    DO UPDATE SET
      stripe_payment_intent=EXCLUDED.stripe_payment_intent
    RETURNING id
  `,[pi1]);

  assert.equal(String(upsert.rows[0].id),String(legacy1));
  assert.equal((await registry(pi1)).owner_id,String(legacy1));

  pass('UPSERT preserva proprietario originale');

  // Riferimenti Wallet.

  const wallet = 'wallet_'+randomUUID();

  await createLegacy(wallet);

  assert.equal(await registry(wallet),undefined);

  pass('Riferimento Wallet escluso dal registro Stripe');

  await createLegacy(null);

  assert.equal(await count(),baseline+2);

  pass('Riferimento nullo non registrato');

  // Validazione formato.

  await reject(
    ()=>createLegacy('invalid_'+randomUUID()),
    '23514',
    'GLOBAL_PI_INVALID_REFERENCE',
    'Riferimento legacy non valido bloccato'
  );

  await reject(
    ()=>bindAr(ar2,'wallet_'+randomUUID()),
    '23514',
    'GLOBAL_PI_INVALID_REFERENCE',
    'Riferimento Wallet in pagamento Stripe A/R bloccato'
  );

  // Proprietari inesistenti.

  await reject(
    ()=>c.query(`
      INSERT INTO public.stripe_payment_intent_registry
        (payment_intent_id,owner_type,owner_id)
      VALUES ($1,'legacy','-1')
    `,[intent()]),
    '23514',
    'GLOBAL_PI_LEGACY_OWNER_NOT_FOUND',
    'Proprietario legacy inesistente bloccato'
  );

  await reject(
    ()=>c.query(`
      INSERT INTO public.stripe_payment_intent_registry
        (payment_intent_id,owner_type,owner_id)
      VALUES ($1,'ar',$2)
    `,[intent(),randomUUID()]),
    '23514',
    'GLOBAL_PI_AR_OWNER_NOT_FOUND',
    'Proprietario A/R inesistente bloccato'
  );

  // Immutabilita registro.

  await reject(
    ()=>c.query(`
      UPDATE public.stripe_payment_intent_registry
      SET owner_id='-1'
      WHERE payment_intent_id=$1
    `,[pi1]),
    '55000',
    'GLOBAL_PI_REGISTRY_IMMUTABLE',
    'Modifica registro bloccata'
  );

  await reject(
    ()=>c.query(`
      DELETE FROM public.stripe_payment_intent_registry
      WHERE payment_intent_id=$1
    `,[pi1]),
    '55000',
    'GLOBAL_PI_REGISTRY_IMMUTABLE',
    'Eliminazione registro bloccata'
  );

  await reject(
    ()=>c.query(`
      TRUNCATE public.stripe_payment_intent_registry
    `),
    '55000',
    'GLOBAL_PI_REGISTRY_IMMUTABLE',
    'TRUNCATE registro bloccato'
  );

  // Integrita finale.

  assert.equal(await count(),baseline+2);

  pass('Nessuna registrazione indebita');

  assert.equal((await registry(pi1)).owner_id,String(legacy1));
  assert.equal((await registry(pi2)).owner_id,String(ar1));

  pass('Proprietari originali preservati');

  const ar2Final = (await c.query(`
    SELECT stripe_payment_intent
    FROM public.ar_pagamenti
    WHERE id=$1
  `,[ar2])).rows[0];

  assert.equal(ar2Final.stripe_payment_intent,null);

  pass('Collisioni non alterano pagamento A/R');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli finali PostgreSQL rispettati');

  assert.equal(passed,22);

  console.log('RISULTATO '+passed+'/22 PASS');

} finally {

  try {

    await c.query('ROLLBACK');

    console.log('ROLLBACK ESEGUITO');

  } finally {

    await c.end();

  }

}
