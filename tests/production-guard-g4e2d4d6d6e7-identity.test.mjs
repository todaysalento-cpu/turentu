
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
    '121_financial_identity_protection.sql'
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

  // Prima associazione corsa incoerente.

  await reject(
    'UPDATE public.pagamenti SET corsa_id=$2 WHERE id=$1',
    [id,rideId === 1 ? 2 : 1],
    '23514',
    'LEGACY_PAYMENT_RIDE_CONFLICT',
    'Prima associazione corsa incoerente bloccata'
  );

  // Prima associazione corsa corretta.

  await update(
    'UPDATE public.pagamenti SET corsa_id=$2 WHERE id=$1',
    [id,rideId],
    'Prima associazione corsa coerente consentita'
  );

  await update(
    'UPDATE public.pagamenti SET corsa_id=$2 WHERE id=$1',
    [id,rideId],
    'Associazione corsa identica consentita'
  );

  await reject(
    'UPDATE public.pagamenti SET corsa_id=$2 WHERE id=$1',
    [id,rideId === 1 ? 2 : 1],
    '55000',
    'LEGACY_PAYMENT_RIDE_IMMUTABLE',
    'Sostituzione corsa bloccata'
  );

  await reject(
    'UPDATE public.pagamenti SET corsa_id=NULL WHERE id=$1',
    [id],
    '55000',
    'LEGACY_PAYMENT_RIDE_IMMUTABLE',
    'Rimozione corsa bloccata'
  );

  // Identita Payment Intent.

  await reject(
    'UPDATE public.pagamenti SET stripe_payment_intent=$2 WHERE id=$1',
    [id,'   '],
    '23514',
    'LEGACY_PAYMENT_EMPTY_INTENT',
    'Payment Intent vuoto bloccato'
  );

  await update(
    'UPDATE public.pagamenti SET stripe_payment_intent=$2 WHERE id=$1',
    [id,pi],
    'Prima associazione Payment Intent consentita'
  );

  await update(
    'UPDATE public.pagamenti SET stripe_payment_intent=$2 WHERE id=$1',
    [id,pi],
    'Payment Intent identico consentito'
  );

  await reject(
    'UPDATE public.pagamenti SET stripe_payment_intent=$2 WHERE id=$1',
    [id,pi+'_other'],
    '55000',
    'LEGACY_PAYMENT_INTENT_IMMUTABLE',
    'Sostituzione Payment Intent bloccata'
  );

  await reject(
    'UPDATE public.pagamenti SET stripe_payment_intent=NULL WHERE id=$1',
    [id],
    '55000',
    'LEGACY_PAYMENT_INTENT_IMMUTABLE',
    'Rimozione Payment Intent bloccata'
  );

  // Identita prenotazione.

  await reject(
    'UPDATE public.pagamenti SET prenotazione_id=$2 WHERE id=$1',
    [id,alternative.id],
    '55000',
    'LEGACY_PAYMENT_BOOKING_IMMUTABLE',
    'Sostituzione prenotazione bloccata'
  );

  await reject(
    'UPDATE public.pagamenti SET prenotazione_id=NULL WHERE id=$1',
    [id],
    '55000',
    'LEGACY_PAYMENT_BOOKING_IMMUTABLE',
    'Rimozione prenotazione bloccata'
  );

  // Identificativo e valuta.

  await reject(
    'UPDATE public.pagamenti SET id=$2 WHERE id=$1',
    [id,id === 1 ? 2 : 1],
    '55000',
    'LEGACY_PAYMENT_ID_IMMUTABLE',
    'Modifica identificativo bloccata'
  );

  await reject(
    'UPDATE public.pagamenti SET currency=$2 WHERE id=$1',
    [id,'usd'],
    '55000',
    'LEGACY_PAYMENT_CURRENCY_IMMUTABLE',
    'Modifica valuta bloccata'
  );

  await reject(
    'UPDATE public.pagamenti SET currency=NULL WHERE id=$1',
    [id],
    '55000',
    'LEGACY_PAYMENT_CURRENCY_IMMUTABLE',
    'Rimozione valuta bloccata'
  );

  // Aggiornamenti finanziari compatibili.

  await update(
    'UPDATE public.pagamenti SET importo=55 WHERE id=$1',
    [id],
    'Aggiornamento importo consentito'
  );

  await update(
    'UPDATE public.pagamenti SET stato=$2 WHERE id=$1',
    [id,'autorizzazione'],
    'Aggiornamento stato consentito'
  );

  await update(
    `UPDATE public.pagamenti
     SET commissione=8.25,
         guadagno_autista=46.75
     WHERE id=$1`,
    [id],
    'Aggiornamento contabilizzazione consentito'
  );

  const final = (await c.query(`
    SELECT *
    FROM public.pagamenti
    WHERE id=$1
  `,[id])).rows[0];

  assert.equal(final.prenotazione_id,fixture.prenotazione_id);
  assert.equal(final.corsa_id,rideId);
  assert.equal(final.stripe_payment_intent,pi);
  assert.equal(final.currency,'eur');

  pass('Identita finanziaria preservata');

  assert.equal(Number(final.importo),55);
  assert.equal(Number(final.commissione),8.25);
  assert.equal(Number(final.guadagno_autista),46.75);

  pass('Valori contabili coerenti');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli PostgreSQL verificati');

  assert.equal(passed,24);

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

console.log('RISULTATO '+passed+'/24 PASS');
