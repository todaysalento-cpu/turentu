
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const {Client} = pg;
const u = new URL(process.env.DATABASE_URL);

if(u.hostname !== '127.0.0.1'){
  throw Error('DATABASE NON LOCALE');
}

u.pathname = '/turentu_wallet_concurrency_test';

const c = new Client({
  connectionString:u.toString(),
  ssl:false
});

let passed = 0;
let tx = false;

const pass = message => {
  console.log('PASS '+(++passed)+' - '+message);
};

await c.connect();

try {

  const identity = (await c.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `)).rows[0];

  assert.equal(identity.db,'turentu_wallet_concurrency_test');
  assert.equal(identity.host,'127.0.0.1');

  pass('Identita database verificata');

  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  tx = true;

  await c.query('SET LOCAL lock_timeout=5000');
  await c.query('SET LOCAL statement_timeout=15000');

  for(const file of [
    '120_financial_history_protection.sql',
    '121_financial_identity_protection.sql',
    '122_booking_financial_integrity.sql'
  ]){

    const sql = fs.readFileSync(
      'migrations/'+file,'utf8'
    ).trim()
     .replace(/^BEGIN;/i,'')
     .replace(/COMMIT;$/i,'');

    await c.query(sql);
  }

  pass('Migrazioni 120 121 122 installate');

  const legacy = (await c.query(`
    SELECT pr.*
    FROM public.prenotazioni pr
    JOIN public.pagamenti p
      ON p.prenotazione_id=pr.id
    WHERE pr.ar_group_id IS NOT NULL
    ORDER BY pr.id
    LIMIT 1
  `)).rows[0];

  assert.ok(legacy);

  pass('Fixture pagamento legacy disponibile');

  const unified = (await c.query(`
    SELECT pr.*
    FROM public.prenotazioni pr
    JOIN public.ar_pagamenti ap
      ON ap.ar_group_id=pr.ar_group_id
    ORDER BY pr.id
    LIMIT 1
  `)).rows[0];

  assert.ok(unified);

  pass('Fixture pagamento unificato disponibile');

  const snapshot = async () => (
    await c.query(`
      SELECT id,cliente_id,corsa_id,
             ar_group_id,ar_tratta,prezzo_totale
      FROM public.prenotazioni
      ORDER BY id
    `)
  ).rows;

  const before = await snapshot();

  const reject = async (
    query,
    params,
    code,
    errorMessage,
    description
  ) => {

    await c.query('SAVEPOINT booking_test');

    try {

      await assert.rejects(
        () => c.query(query,params),
        e => e.code === code &&
             e.message === errorMessage
      );

    } finally {

      await c.query(
        'ROLLBACK TO SAVEPOINT booking_test'
      );

      await c.query(
        'RELEASE SAVEPOINT booking_test'
      );

    }

    pass(description);
  };

  const allowed = async (
    query,
    params,
    description
  ) => {

    await c.query('SAVEPOINT booking_allowed');

    try {

      const r = await c.query(query,params);

      assert.equal(r.rowCount,1);

      pass(description);

    } finally {

      await c.query(
        'ROLLBACK TO SAVEPOINT booking_allowed'
      );

      await c.query(
        'RELEASE SAVEPOINT booking_allowed'
      );

    }
  };

  for(const [name,b] of [
    ['LEGACY',legacy],
    ['UNIFIED',unified]
  ]){

    await reject(
      'DELETE FROM public.prenotazioni WHERE id=$1',
      [b.id],
      '55000',
      'BOOKING_FINANCIAL_HISTORY_PROTECTED',
      name+' - Eliminazione prenotazione bloccata'
    );

    await reject(
      'UPDATE public.prenotazioni SET id=$2 WHERE id=$1',
      [b.id,b.id === 1 ? 2 : 1],
      '55000',
      'BOOKING_FINANCIAL_ID_IMMUTABLE',
      name+' - Modifica ID bloccata'
    );

    await reject(
      'UPDATE public.prenotazioni SET cliente_id=$2 WHERE id=$1',
      [b.id,b.cliente_id === 1 ? 2 : 1],
      '55000',
      'BOOKING_FINANCIAL_CUSTOMER_IMMUTABLE',
      name+' - Sostituzione cliente bloccata'
    );

    await reject(
      'UPDATE public.prenotazioni SET corsa_id=$2 WHERE id=$1',
      [b.id,b.corsa_id === 1 ? 2 : 1],
      '55000',
      'BOOKING_FINANCIAL_RIDE_IMMUTABLE',
      name+' - Sostituzione corsa bloccata'
    );

    await reject(
      'UPDATE public.prenotazioni SET ar_tratta=$2 WHERE id=$1',
      [b.id,b.ar_tratta === 'andata' ? 'ritorno' : 'andata'],
      '55000',
      'BOOKING_FINANCIAL_LEG_IMMUTABLE',
      name+' - Inversione tratta bloccata'
    );

    await allowed(
      'UPDATE public.prenotazioni SET cliente_id=cliente_id WHERE id=$1',
      [b.id],
      name+' - Identita invariata consentita'
    );

    await allowed(
      'UPDATE public.prenotazioni SET prezzo_totale=55 WHERE id=$1',
      [b.id],
      name+' - Aggiornamento prezzo consentito'
    );

  }

  // Il trigger della migrazione 119 viene
  // eseguito prima del nuovo trigger.

  await reject(
    `UPDATE public.prenotazioni
     SET ar_group_id=NULL,ar_tratta=NULL
     WHERE id=$1`,
    [unified.id],
    '23514',
    'AR_UNIFIED_BOOKING_REASSIGNMENT_FORBIDDEN',
    'UNIFIED - Rimozione gruppo A/R bloccata'
  );

  await reject(
    `UPDATE public.prenotazioni
     SET ar_group_id=NULL,ar_tratta=NULL
     WHERE id=$1`,
    [legacy.id],
    '55000',
    'BOOKING_FINANCIAL_GROUP_IMMUTABLE',
    'LEGACY - Rimozione gruppo A/R bloccata'
  );

  await reject(
    'TRUNCATE TABLE public.prenotazioni CASCADE',
    [],
    '55000',
    'BOOKING_FINANCIAL_TRUNCATE_FORBIDDEN',
    'TRUNCATE prenotazioni bloccato'
  );

  assert.deepEqual(await snapshot(),before);

  pass('Storico prenotazioni preservato');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli PostgreSQL verificati');

  assert.equal(passed,23);

} finally {

  try {

    if(tx){
      await c.query('ROLLBACK');
      console.log('ROLLBACK ESEGUITO');
    }

  } finally {
    await c.end();
  }

}

console.log('RISULTATO '+passed+'/23 PASS');
