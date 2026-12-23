import fs from 'node:fs';
import {resolveArModelAAuthorization} from '../services/payments/ar-model-a-resolver.service.js';
import {inspectArCaptureReadiness} from '../services/payments/ar-operational-guard.service.js';
import {authorizeArWalletTx} from '../services/payments/ar-wallet-payment.service.js';
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {reserveWallet} from '../services/payments/wallet-reservation.service.js';
import {getWalletBalance} from '../services/payments/wallet-balance.service.js';
const u=new URL(process.env.DATABASE_URL);
if(u.hostname!=='127.0.0.1'||u.pathname!=='/turentu_wallet_concurrency_test')throw Error('DATABASE NON SICURO');
const c=new pg.Client({connectionString:u.toString(),ssl:false});
let passed=0;
const pass=n=>{passed++;console.log('PASS '+passed+' - '+n)};
await c.connect();
try {
const d=(await c.query('SELECT current_database() AS db,host(inet_server_addr()) AS host')).rows[0];
if(d.db!=='turentu_wallet_concurrency_test'||d.host!=='127.0.0.1')throw Error('DATABASE NON SICURO');
await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
const createUser=async()=>Number((await c.query('INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo) VALUES($1,$2,$3,$4,$5) RETURNING id',['WALLET TEST',randomUUID()+'@example.invalid','cliente','test-disabled','test'])).rows[0].id);
const a=await createUser();
const b=await createUser();
const group=async user=>{const id=randomUUID();await c.query('INSERT INTO public.ar_gruppi(id,cliente_id,expires_at,prezzo_andata_cents,prezzo_ritorno_cents,andata_tipo,ritorno_tipo) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,user,new Date(Date.now()+3600000),6000,6000,'condivisa','condivisa']);return id};
await c.query('INSERT INTO public.transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,$2,$3,$4)',[a,500,'RICARICA_WALLET',randomUUID()]);
const flush=()=>c.query('SET CONSTRAINTS ALL IMMEDIATE');
const deferred=()=>c.query('SET CONSTRAINTS ALL DEFERRED');
const rejectDeferred=async(fn,message,name)=>{await c.query('SAVEPOINT deferred_test');try{await fn();await assert.rejects(flush,e=>e.message===message);pass(name)}finally{await c.query('ROLLBACK TO SAVEPOINT deferred_test');await c.query('RELEASE SAVEPOINT deferred_test')}};

const driver = async () => Number((await c.query(
  'INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo,modalita_operativa) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
  ['AR CONCURRENCY DRIVER',randomUUID()+'@example.invalid','autista','test-disabled','test','singolo']
)).rows[0].id);

const vehicle = async d => Number((await c.query(
  'INSERT INTO public.veicolo(driver_id,modello,posti_totali,ambiente_operativo) VALUES($1,$2,$3,$4) RETURNING id',
  [d,'AR CONCURRENCY VEHICLE',4,'test']
)).rows[0].id);

const v = await vehicle(await driver());

const fixtures = [];

for(let i=0;i<4;i++){
  const gid = await group(a);
  const h = 24+i*24;

  const r = Number((await c.query(
    'INSERT INTO public.corse(veicolo_id,start_datetime,arrivo_datetime,tipo_corsa,stato,posti_totali,posti_disponibili,posti_prenotati,origine_address,destinazione_address) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
    [v,new Date(Date.now()+h*3600000),new Date(Date.now()+(h+1)*3600000),'condivisa','accettata',4,3,1,'AR TEST ORIGINE','AR TEST DESTINAZIONE']
  )).rows[0].id);

  const t = (await c.query(
    'INSERT INTO public.corse_tratte(corsa_id,direzione,distanza_km,durata_secondi,partenza_prevista,arrivo_previsto,stato_temporale) SELECT id,$2,20,3600,start_datetime,arrivo_datetime,$3 FROM public.corse WHERE id=$1 RETURNING id',
    [r,'andata','programmato']
  )).rows[0].id;

  const bookingId = Number((await c.query(
    'INSERT INTO public.prenotazioni(corsa_id,cliente_id,posti_prenotati,posti_richiesti,prezzo_totale,ar_group_id,ar_tratta,tratta_id,start_offset,end_offset,km_utente,start_index_polyline,end_index_polyline) VALUES($1,$2,1,1,60,$3,$4,$5,0,20000,20,0,1) RETURNING id',
    [r,a,gid,'andata',t]
  )).rows[0].id);

  fixtures.push({gid,bookingId});
}

await flush();

const committed = await c.query('COMMIT');
assert.equal(committed.command,'COMMIT');

pass('Quattro fixture concorrenti confermate');

const x = new pg.Client({
  connectionString:u.toString(),
  ssl:false
});

const y = new pg.Client({
  connectionString:u.toString(),
  ssl:false
});

try {
  await x.connect();
  await y.connect();

  for(const z of [x,y]){
    const identity = (await z.query(
      'SELECT current_database() AS db,host(inet_server_addr()) AS host'
    )).rows[0];

    assert.equal(identity.db,'turentu_wallet_concurrency_test');
    assert.equal(identity.host,'127.0.0.1');
  }

  const begin = async z => {
    await z.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await z.query('SET LOCAL lock_timeout=1500');
    await z.query('SET LOCAL statement_timeout=10000');
    await z.query('SET CONSTRAINTS ALL DEFERRED');
  };

  const commit = async z => {
    const result = await z.query('COMMIT');
    assert.equal(result.command,'COMMIT');
  };

  const rollback = z => z.query('ROLLBACK');

  const legacy = (z,f) => z.query(
    'INSERT INTO public.pagamenti(prenotazione_id,importo,currency,stato,tipo_corsa) VALUES($1,60,$2,$3,$4) RETURNING id',
    [f.bookingId,'eur','pendente','condivisa']
  );

  const unified = (z,f) =>
    authorizeArWalletTx(z,{
      userId:a,
      groupId:f.gid
    });

  const payments = [];

  // Creazione pagamenti sintetici indipendenti.

  await begin(x);

  for(const f of fixtures){

    const result = await legacy(x,f);

    assert.equal(result.rowCount,1);

    payments.push(result.rows[0].id);

  }

  await commit(x);

  pass('Quattro pagamenti sintetici confermati');

  const newIntent = () =>
    'pi_test_guard_'+randomUUID().replaceAll('-','');

  const bind = (z,id,pi) => z.query(
    `UPDATE public.pagamenti
     SET stripe_payment_intent=$2
     WHERE id=$1
     RETURNING stripe_payment_intent`,
    [id,pi]
  );

  const readIntent = async id => (
    await c.query(
      `SELECT stripe_payment_intent
       FROM public.pagamenti
       WHERE id=$1`,
      [id]
    )
  ).rows[0].stripe_payment_intent;

  const conflict = e => e.code === '55P03';

  const immutable = e =>
    e.code === '55000' &&
    e.message === 'LEGACY_PAYMENT_INTENT_IMMUTABLE';

  // SCENARIO 1: associazioni differenti, COMMIT.

  const p1 = payments[0];
  const pi1a = newIntent();
  const pi1b = newIntent();

  await begin(x);

  assert.equal((await bind(x,p1,pi1a)).rowCount,1);

  await begin(y);

  await assert.rejects(
    ()=>bind(y,p1,pi1b),
    conflict
  );

  pass('Payment Intent concorrente bloccato');

  await rollback(y);
  await commit(x);

  await begin(y);

  await assert.rejects(
    ()=>bind(y,p1,pi1b),
    immutable
  );

  pass('Sostituzione dopo COMMIT impedita');

  await rollback(y);

  assert.equal(await readIntent(p1),pi1a);

  pass('Payment Intent originale preservato');

  // SCENARIO 2: associazioni differenti, ROLLBACK.

  const p2 = payments[1];
  const pi2a = newIntent();
  const pi2b = newIntent();

  await begin(x);
  await bind(x,p2,pi2a);

  await begin(y);

  await assert.rejects(
    ()=>bind(y,p2,pi2b),
    conflict
  );

  pass('Conflitto prima del rollback associazione');

  await rollback(y);
  await rollback(x);

  assert.equal(await readIntent(p2),null);

  pass('Rollback ripristina Payment Intent nullo');

  await begin(y);

  assert.equal((await bind(y,p2,pi2b)).rowCount,1);

  await commit(y);

  assert.equal(await readIntent(p2),pi2b);

  pass('Nuova associazione consentita dopo rollback');

  // SCENARIO 3: associazione identica.

  const p3 = payments[2];
  const pi3 = newIntent();

  await begin(x);
  await bind(x,p3,pi3);

  await begin(y);

  await assert.rejects(
    ()=>bind(y,p3,pi3),
    conflict
  );

  pass('Associazione identica concorrente serializzata');

  await rollback(y);
  await commit(x);

  await begin(y);

  assert.equal((await bind(y,p3,pi3)).rowCount,1);

  await commit(y);

  assert.equal(await readIntent(p3),pi3);

  pass('Ripetizione identica consentita dopo COMMIT');

  // SCENARIO 4: rimozione associazione.

  const p4 = payments[3];
  const pi4 = newIntent();

  await begin(x);
  await bind(x,p4,pi4);

  await begin(y);

  await assert.rejects(
    ()=>bind(y,p4,null),
    conflict
  );

  pass('Rimozione concorrente bloccata');

  await rollback(y);
  await commit(x);

  await begin(y);

  await assert.rejects(
    ()=>bind(y,p4,null),
    immutable
  );

  pass('Rimozione dopo COMMIT impedita');

  await rollback(y);

  assert.equal(await readIntent(p4),pi4);

  pass('Riferimento finanziario preservato');

  // Verifica finale.

  const expected = [pi1a,pi2b,pi3,pi4];

  for(let i=0;i<payments.length;i++){

    assert.equal(
      await readIntent(payments[i]),
      expected[i]
    );

    pass('Identita finanziaria pagamento '+(i+1));

  }

  const balance = await getWalletBalance(c,a);

  assert.equal(balance.balanceCents,50000);
  assert.equal(balance.reservedCents,0);
  assert.equal(balance.availableCents,50000);

  pass('Saldo Wallet invariato');

  assert.equal(passed,18);

  console.log('RISULTATO '+passed+'/18 PASS');

} finally {

  await Promise.allSettled([
    x.query('ROLLBACK'),
    y.query('ROLLBACK')
  ]);

  await Promise.allSettled([
    x.end(),
    y.end()
  ]);

}

} finally {

  try {
    await c.query('ROLLBACK');
  } finally {
    await c.end();
  }

}
