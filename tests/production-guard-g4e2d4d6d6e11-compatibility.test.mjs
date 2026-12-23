
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import {randomUUID} from 'node:crypto';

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

  for(const file of [
    '120_financial_history_protection.sql',
    '121_financial_identity_protection.sql','122_booking_financial_integrity.sql'
  ]){

    const sql = fs.readFileSync(
      'migrations/'+file,'utf8'
    ).trim()
     .replace(/^BEGIN;/i,'')
     .replace(/COMMIT;$/i,'');

    await c.query(sql);
  }

  pass('Migrazioni 120 e 121 installate');

  const fixture = (await c.query(`
    SELECT p.*, pr.corsa_id AS actual_ride_id
    FROM public.pagamenti p
    JOIN public.prenotazioni pr
      ON pr.id=p.prenotazione_id
    WHERE p.corsa_id IS NULL
      AND p.stripe_payment_intent IS NULL
      AND p.currency='eur'
    ORDER BY p.id
    LIMIT 1
  `)).rows[0];

  assert.ok(fixture);

  const id = fixture.id;
const createUser=async()=>Number((await c.query('INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo) VALUES($1,$2,$3,$4,$5) RETURNING id',['WALLET TEST',randomUUID()+'@example.invalid','cliente','test-disabled','test'])).rows[0].id);

const b=await createUser();
const driver = async () => Number((await c.query(
  'INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo,modalita_operativa) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
  ['AR CONCURRENCY DRIVER',randomUUID()+'@example.invalid','autista','test-disabled','test','singolo']
)).rows[0].id);

const vehicle = async d => Number((await c.query(
  'INSERT INTO public.veicolo(driver_id,modello,posti_totali,ambiente_operativo) VALUES($1,$2,$3,$4) RETURNING id',
  [d,'AR CONCURRENCY VEHICLE',4,'test']
)).rows[0].id);


const v=await vehicle(await driver());
const alternativeRideId = Number((await c.query(`
  INSERT INTO public.corse(
    veicolo_id,start_datetime,arrivo_datetime,
    tipo_corsa,stato,posti_totali,
    posti_disponibili,posti_prenotati,
    origine_address,destinazione_address
  )
  VALUES($1,$2,$3,$4,$5,4,3,1,$6,$7)
  RETURNING id
`,[
  v,
  new Date(Date.now()+86400000),
  new Date(Date.now()+90000000),
  'condivisa',
  'accettata',
  'TEST ORIGINE',
  'TEST DESTINAZIONE'
])).rows[0].id);

const trattaId = (await c.query(`
  INSERT INTO public.corse_tratte(
    corsa_id,direzione,distanza_km,
    durata_secondi,partenza_prevista,
    arrivo_previsto,stato_temporale
  )
  SELECT id,'andata',20,3600,
         start_datetime,arrivo_datetime,
         'programmato'
  FROM public.corse
  WHERE id=$1
  RETURNING id
`,[alternativeRideId])).rows[0].id;

const bookingId = Number((await c.query(`
  INSERT INTO public.prenotazioni(
    corsa_id,cliente_id,posti_prenotati,
    posti_richiesti,prezzo_totale,tratta_id,
    start_offset,end_offset,km_utente,
    start_index_polyline,end_index_polyline
  )
  VALUES($1,$2,1,1,60,$3,0,20000,20,0,1)
  RETURNING id
`,[alternativeRideId,b,trattaId])).rows[0].id);


const alternative={id:bookingId};
  const rideId = fixture.actual_ride_id;
  const pi = 'pi_test_guard_'+randomUUID().replaceAll('-','');

  pass('Fixture finanziaria disponibile');

  const reject = async (
    query,
    params,
    code,
    errorMessage,
    description
  ) => {

    await c.query('SAVEPOINT identity_test');

    try {

      await assert.rejects(
        () => c.query(query,params),
        e => e.code === code &&
             e.message === errorMessage
      );

    } finally {

      await c.query(
        'ROLLBACK TO SAVEPOINT identity_test'
      );

      await c.query(
        'RELEASE SAVEPOINT identity_test'
      );

    }

    pass(description);
  };

  const update = async (sql,params,message) => {

    const result = await c.query(sql,params);

    assert.equal(result.rowCount,1);

    pass(message);
  };


  const booking = (await c.query(`
    SELECT *
    FROM public.prenotazioni
    WHERE id=$1
  `,[alternative.id])).rows[0];

  assert.ok(booking);
  assert.equal(booking.ar_group_id,null);
  assert.equal(booking.ar_tratta,null);

  pass('Prenotazione indipendente disponibile');

  const financial = (await c.query(`
    SELECT count(*) AS n
    FROM public.pagamenti
    WHERE prenotazione_id=$1
  `,[booking.id])).rows[0];

  assert.equal(Number(financial.n),0);

  pass('Prenotazione priva di vincoli finanziari');

  // Aggiornamento prezzo non vincolato.

  await update(
    'UPDATE public.prenotazioni SET prezzo_totale=45 WHERE id=$1',
    [booking.id],
    'Aggiornamento prezzo indipendente consentito'
  );

  // Aggiornamento identita invariata.

  await update(
    'UPDATE public.prenotazioni SET cliente_id=cliente_id WHERE id=$1',
    [booking.id],
    'Identita invariata consentita'
  );

  // Eliminazione prenotazione non vincolata.

  await c.query('SAVEPOINT independent_delete');

  try {

    const deleted = await c.query(`
      DELETE FROM public.prenotazioni
      WHERE id=$1
      RETURNING id
    `,[booking.id]);

    assert.equal(deleted.rowCount,1);

    pass('Eliminazione prenotazione non vincolata consentita');

    const remaining = await c.query(`
      SELECT id
      FROM public.prenotazioni
      WHERE id=$1
    `,[booking.id]);

    assert.equal(remaining.rowCount,0);

    pass('Eliminazione effettivamente verificata');

    await c.query('SET CONSTRAINTS ALL IMMEDIATE');

    pass('Vincoli eliminazione indipendente rispettati');

  } finally {

    await c.query(
      'ROLLBACK TO SAVEPOINT independent_delete'
    );

    await c.query(
      'RELEASE SAVEPOINT independent_delete'
    );

  }

  const restored = await c.query(`
    SELECT id,prezzo_totale
    FROM public.prenotazioni
    WHERE id=$1
  `,[booking.id]);

  assert.equal(restored.rowCount,1);
  assert.equal(Number(restored.rows[0].prezzo_totale),45);

  pass('Ripristino prenotazione verificato');

  // Compatibilita con aggiornamenti economici legacy.

  await update(
    'UPDATE public.pagamenti SET importo=55 WHERE id=$1',
    [id],
    'Aggiornamento economico legacy consentito'
  );

  // Lo storico finanziario resta protetto.

  await reject(
    'DELETE FROM public.pagamenti WHERE id=$1',
    [id],
    '55000',
    'LEGACY_PAYMENT_HISTORY_PROTECTED',
    'Protezione storico legacy confermata'
  );

  await reject(
    'DELETE FROM public.prenotazioni WHERE id=$1',
    [fixture.prenotazione_id],
    '55000',
    'BOOKING_FINANCIAL_HISTORY_PROTECTED',
    'Protezione prenotazione finanziaria confermata'
  );

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Regressione vincoli PostgreSQL superata');

  assert.equal(passed,15);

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

console.log('RISULTATO '+passed+'/15 PASS');
