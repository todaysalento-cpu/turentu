
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';

const u = new URL(process.env.DATABASE_URL);

if(u.hostname !== '127.0.0.1')
  throw Error('DATABASE NON LOCALE');

u.pathname = '/turentu_wallet_concurrency_test';

const config = {
  connectionString:u.toString(),
  ssl:false
};

const c = new pg.Client(config);
const x = new pg.Client(config);
const y = new pg.Client(config);

let passed = 0;

const pass = name => {
  passed++;
  console.log('PASS '+passed+' - '+name);
};

const intent = () =>
  'pi_test_concurrent_'+randomUUID().replaceAll('-','');

const verify = async z => {

  const d = (await z.query(
    'SELECT current_database() AS db,host(inet_server_addr()) AS host'
  )).rows[0];

  assert.equal(d.db,'turentu_wallet_concurrency_test');
  assert.equal(d.host,'127.0.0.1');

};

const begin = async z => {

  await z.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  await z.query("SET LOCAL lock_timeout='1500ms'");
  await z.query("SET LOCAL statement_timeout='10s'");

};

const commit = async z => {

  await z.query('SET CONSTRAINTS ALL IMMEDIATE');

  const result = await z.query('COMMIT');

  assert.equal(result.command,'COMMIT');

};

const rollback = z => z.query('ROLLBACK');

const conflict = e => e.code === '55P03';

const ownerConflict = e =>
  e.code === '23505' &&
  e.message === 'GLOBAL_PI_OWNER_CONFLICT';

try {

  await Promise.all([
    c.connect(),
    x.connect(),
    y.connect()
  ]);

  await Promise.all([
    verify(c),
    verify(x),
    verify(y)
  ]);

  pass('Tre connessioni locali verificate');

  const registry = async pi => (
    await c.query(`
      SELECT owner_type,owner_id
      FROM public.stripe_payment_intent_registry
      WHERE payment_intent_id=$1
    `,[pi])
  ).rows[0];

  const registryCount = async () => Number((
    await c.query(`
      SELECT count(*) AS n
      FROM public.stripe_payment_intent_registry
    `)
  ).rows[0].n);

  const baseline = await registryCount();

  const triggers = await c.query(`
    SELECT tgname,tgenabled
    FROM pg_trigger
    WHERE NOT tgisinternal
      AND tgname LIKE 'global_pi_%'
  `);

  assert.equal(triggers.rowCount,5);
  assert.ok(triggers.rows.every(r=>r.tgenabled==='O'));

  pass('Cinque trigger Global Registry attivi');

  // Preparazione fixture sintetiche.

  await begin(c);

  const user = Number((await c.query(`
    INSERT INTO public.utente
      (nome,email,tipo,password,ambiente_operativo)
    VALUES ($1,$2,$3,$4,$5)
    RETURNING id
  `,[
    'GLOBAL CONCURRENCY TEST',
    randomUUID()+'@example.invalid',
    'cliente',
    'test-disabled',
    'test'
  ])).rows[0].id);

  const fixtures = [];

  for(let i=0;i<4;i++){

    const gid = randomUUID();

    await c.query(`
      INSERT INTO public.ar_gruppi
        (id,cliente_id,expires_at,
         prezzo_andata_cents,prezzo_ritorno_cents,
         andata_tipo,ritorno_tipo)
      VALUES ($1,$2,$3,6000,6000,'condivisa','condivisa')
    `,[gid,user,new Date(Date.now()+3600000)]);

    const ar = (await c.query(`
      INSERT INTO public.ar_pagamenti
        (ar_group_id,cliente_id,metodo,
         importo_autorizzabile_cents)
      VALUES ($1,$2,'stripe',12000)
      RETURNING id
    `,[gid,user])).rows[0].id;

    const legacy = (await c.query(`
      INSERT INTO public.pagamenti
        (importo,currency,stato,tipo_corsa)
      VALUES (120,'eur','pendente','condivisa')
      RETURNING id
    `)).rows[0].id;

    fixtures.push({
      gid,
      ar,
      legacy,
      pi:intent()
    });

  }

  await commit(c);

  pass('Quattro coppie finanziarie sintetiche confermate');

  assert.equal(await registryCount(),baseline);

  pass('Fixture senza Payment Intent non registrate');

  const bindLegacy = (z,f) => z.query(`
    UPDATE public.pagamenti
    SET stripe_payment_intent=$2
    WHERE id=$1
    RETURNING id
  `,[f.legacy,f.pi]);

  const bindAr = (z,f) => z.query(`
    UPDATE public.ar_pagamenti
    SET stripe_payment_intent=$2
    WHERE id=$1
    RETURNING id
  `,[f.ar,f.pi]);

  const readLegacy = async f => (
    await c.query(`
      SELECT stripe_payment_intent
      FROM public.pagamenti
      WHERE id=$1
    `,[f.legacy])
  ).rows[0].stripe_payment_intent;

  const readAr = async f => (
    await c.query(`
      SELECT stripe_payment_intent
      FROM public.ar_pagamenti
      WHERE id=$1
    `,[f.ar])
  ).rows[0].stripe_payment_intent;

  // SCENARIO 1: legacy prima, COMMIT.

  const f1 = fixtures[0];

  await begin(x);

  assert.equal((await bindLegacy(x,f1)).rowCount,1);

  await begin(y);

  await assert.rejects(
    ()=>bindAr(y,f1),
    conflict
  );

  pass('Legacy concorrente blocca acquisizione A/R');

  await rollback(y);
  await commit(x);

  await begin(y);

  await assert.rejects(
    ()=>bindAr(y,f1),
    ownerConflict
  );

  pass('Collisione A/R dopo COMMIT legacy impedita');

  await rollback(y);

  assert.equal((await registry(f1.pi)).owner_type,'legacy');
  assert.equal(await readLegacy(f1),f1.pi);
  assert.equal(await readAr(f1),null);

  pass('Proprietario legacy preservato');

  // SCENARIO 2: legacy prima, ROLLBACK.

  const f2 = fixtures[1];

  await begin(x);
  await bindLegacy(x,f2);

  await begin(y);

  await assert.rejects(
    ()=>bindAr(y,f2),
    conflict
  );

  pass('Conflitto prima del rollback legacy');

  await rollback(y);
  await rollback(x);

  assert.equal(await registry(f2.pi),undefined);

  pass('Rollback legacy libera riferimento globale');

  await begin(y);

  assert.equal((await bindAr(y,f2)).rowCount,1);

  await commit(y);

  assert.equal((await registry(f2.pi)).owner_type,'ar');
  assert.equal(await readLegacy(f2),null);
  assert.equal(await readAr(f2),f2.pi);

  pass('Acquisizione A/R consentita dopo rollback legacy');

  // SCENARIO 3: A/R prima, COMMIT.

  const f3 = fixtures[2];

  await begin(x);
  await bindAr(x,f3);

  await begin(y);

  await assert.rejects(
    ()=>bindLegacy(y,f3),
    conflict
  );

  pass('A/R concorrente blocca acquisizione legacy');

  await rollback(y);
  await commit(x);

  await begin(y);

  await assert.rejects(
    ()=>bindLegacy(y,f3),
    ownerConflict
  );

  pass('Collisione legacy dopo COMMIT A/R impedita');

  await rollback(y);

  assert.equal((await registry(f3.pi)).owner_type,'ar');
  assert.equal(await readAr(f3),f3.pi);
  assert.equal(await readLegacy(f3),null);

  pass('Proprietario A/R preservato');

  // SCENARIO 4: A/R prima, ROLLBACK.

  const f4 = fixtures[3];

  await begin(x);
  await bindAr(x,f4);

  await begin(y);

  await assert.rejects(
    ()=>bindLegacy(y,f4),
    conflict
  );

  pass('Conflitto prima del rollback A/R');

  await rollback(y);
  await rollback(x);

  assert.equal(await registry(f4.pi),undefined);

  pass('Rollback A/R libera riferimento globale');

  await begin(y);

  assert.equal((await bindLegacy(y,f4)).rowCount,1);

  await commit(y);

  assert.equal((await registry(f4.pi)).owner_type,'legacy');
  assert.equal(await readLegacy(f4),f4.pi);
  assert.equal(await readAr(f4),null);

  pass('Acquisizione legacy consentita dopo rollback A/R');

  // Verifica finale.

  const expected = ['legacy','ar','ar','legacy'];

  for(let i=0;i<fixtures.length;i++){

    const f = fixtures[i];
    const r = await registry(f.pi);

    assert.equal(r.owner_type,expected[i]);

    assert.equal(
      r.owner_id,
      String(expected[i]==='legacy'?f.legacy:f.ar)
    );

    pass('Proprietario globale corretto '+(i+1));

  }

  assert.equal(await registryCount(),baseline+4);

  pass('Quattro sole nuove registrazioni');

  const collisions = await c.query(`
    SELECT count(*) AS n
    FROM public.pagamenti p
    JOIN public.ar_pagamenti a
      ON p.stripe_payment_intent=a.stripe_payment_intent
    WHERE p.stripe_payment_intent IS NOT NULL
  `);

  assert.equal(Number(collisions.rows[0].n),0);

  pass('Zero collisioni legacy-A/R');

  const orphaned = await c.query(`
    SELECT count(*) AS n
    FROM public.stripe_payment_intent_registry r
    WHERE
      (
        r.owner_type='legacy'
        AND NOT EXISTS (
          SELECT 1 FROM public.pagamenti p
          WHERE p.id::text=r.owner_id
            AND p.stripe_payment_intent=r.payment_intent_id
        )
      )
      OR
      (
        r.owner_type='ar'
        AND NOT EXISTS (
          SELECT 1 FROM public.ar_pagamenti a
          WHERE a.id::text=r.owner_id
            AND a.stripe_payment_intent=r.payment_intent_id
        )
      )
  `);

  assert.equal(Number(orphaned.rows[0].n),0);

  pass('Zero registrazioni orfane');

  const missing = await c.query(`
    SELECT count(*) AS n
    FROM (
      SELECT stripe_payment_intent AS pi,
             'legacy' AS owner_type,
             id::text AS owner_id
      FROM public.pagamenti
      WHERE stripe_payment_intent ~ '^pi_[A-Za-z0-9_]+$'

      UNION ALL

      SELECT stripe_payment_intent,
             'ar',
             id::text
      FROM public.ar_pagamenti
      WHERE stripe_payment_intent IS NOT NULL
    ) p
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.stripe_payment_intent_registry r
      WHERE r.payment_intent_id=p.pi
        AND r.owner_type=p.owner_type
        AND r.owner_id=p.owner_id
    )
  `);

  assert.equal(Number(missing.rows[0].n),0);

  pass('Zero Payment Intent privi di registrazione');

  assert.equal(passed,24);

  console.log('RISULTATO '+passed+'/24 PASS');

} finally {

  await Promise.allSettled([
    c.query('ROLLBACK'),
    x.query('ROLLBACK'),
    y.query('ROLLBACK')
  ]);

  await Promise.allSettled([
    c.end(),
    x.end(),
    y.end()
  ]);

}
