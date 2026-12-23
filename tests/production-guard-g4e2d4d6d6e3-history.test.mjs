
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

  await c.query('BEGIN');
  tx = true;

  await c.query('SET LOCAL lock_timeout=5000');
  await c.query('SET LOCAL statement_timeout=15000');

  const sql = fs.readFileSync(
    'migrations/120_financial_history_protection.sql',
    'utf8'
  ).trim()
   .replace(/^BEGIN;/i,'')
   .replace(/COMMIT;$/i,'');

  await c.query(sql);

  pass('Migrazione 120 installata temporaneamente');

  const fixture = (await c.query(`
    SELECT p.id AS payment_id,
           p.stato,
           p.importo,
           pr.id AS booking_id,
           pr.cliente_id,
           co.id AS ride_id,
           co.veicolo_id
    FROM public.pagamenti p
    JOIN public.prenotazioni pr
      ON pr.id=p.prenotazione_id
    JOIN public.corse co
      ON co.id=pr.corsa_id
    ORDER BY p.id
    LIMIT 1
  `)).rows[0];

  assert.ok(fixture);

  pass('Fixture finanziaria disponibile');

  const initialCount = Number((await c.query(`
    SELECT count(*) AS n
    FROM public.pagamenti
  `)).rows[0].n);

  const reject = async (
    query,
    params,
    message,
    allowForeignKey = false
  ) => {

    await c.query('SAVEPOINT history_test');

    try {

      await assert.rejects(
        () => c.query(query,params),
        e => (
          e.code === '55000' &&
          e.message === 'LEGACY_PAYMENT_HISTORY_PROTECTED'
        ) || (
          allowForeignKey && e.code === '23503'
        )
      );

    } finally {

      await c.query(
        'ROLLBACK TO SAVEPOINT history_test'
      );

      await c.query(
        'RELEASE SAVEPOINT history_test'
      );

    }

    pass(message);
  };

  // Eliminazione diretta.

  await reject(
    'DELETE FROM public.pagamenti WHERE id=$1',
    [fixture.payment_id],
    'Eliminazione diretta pagamento impedita'
  );

  // Eliminazione attraverso prenotazione.

  await reject(
    'DELETE FROM public.prenotazioni WHERE id=$1',
    [fixture.booking_id],
    'Eliminazione prenotazione protetta',
    true
  );

  // Eliminazione attraverso corsa.

  await reject(
    'DELETE FROM public.corse WHERE id=$1',
    [fixture.ride_id],
    'Eliminazione corsa protetta',
    true
  );

  // Eliminazione attraverso veicolo.

  await reject(
    'DELETE FROM public.veicolo WHERE id=$1',
    [fixture.veicolo_id],
    'Eliminazione veicolo protetta',
    true
  );

  // Eliminazione attraverso account cliente.

  await reject(
    'DELETE FROM public.utente WHERE id=$1',
    [fixture.cliente_id],
    'Eliminazione cliente protetta',
    true
  );

  // Protezione TRUNCATE.

  await reject(
    'TRUNCATE TABLE public.pagamenti',
    [],
    'TRUNCATE pagamenti impedito'
  );

  // Aggiornamento finanziario legittimo.

  await c.query('SAVEPOINT legitimate_update');

  try {

    const updated = await c.query(`
      UPDATE public.pagamenti
      SET stato='annullato'
      WHERE id=$1
      RETURNING stato
    `,[fixture.payment_id]);

    assert.equal(updated.rowCount,1);
    assert.equal(updated.rows[0].stato,'annullato');

    pass('Aggiornamento stato finanziario consentito');

  } finally {

    await c.query(
      'ROLLBACK TO SAVEPOINT legitimate_update'
    );

    await c.query(
      'RELEASE SAVEPOINT legitimate_update'
    );

  }

  const finalCount = Number((await c.query(`
    SELECT count(*) AS n
    FROM public.pagamenti
  `)).rows[0].n);

  assert.equal(finalCount,initialCount);

  pass('Numero pagamenti invariato');

  const finalPayment = (await c.query(`
    SELECT stato,importo
    FROM public.pagamenti
    WHERE id=$1
  `,[fixture.payment_id])).rows[0];

  assert.equal(finalPayment.stato,fixture.stato);
  assert.equal(finalPayment.importo,fixture.importo);

  pass('Importo e stato originale preservati');

  assert.equal(passed,12);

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

console.log('RISULTATO '+passed+'/12 PASS');
