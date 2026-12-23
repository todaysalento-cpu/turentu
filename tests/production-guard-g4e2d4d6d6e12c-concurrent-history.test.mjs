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

  const remove = (z,f) => z.query(
    'DELETE FROM public.prenotazioni WHERE id=$1 RETURNING id',
    [f.bookingId]
  );

  const conflict = e => e.code === '55P03';

  const protectedHistory = e =>
    e.code === '55000' &&
    e.message === 'BOOKING_FINANCIAL_HISTORY_PROTECTED';

  const bookingCount = async f => Number(
    (await c.query(
      'SELECT count(*) AS n FROM public.prenotazioni WHERE id=$1',
      [f.bookingId]
    )).rows[0].n
  );

  const paymentCount = async f => Number(
    (await c.query(
      'SELECT count(*) AS n FROM public.pagamenti WHERE prenotazione_id=$1',
      [f.bookingId]
    )).rows[0].n
  );

  // SCENARIO 1: pagamento prima, COMMIT.

  const f1 = fixtures[0];

  await begin(x);
  await legacy(x,f1);

  await begin(y);

  await assert.rejects(
    ()=>remove(y,f1),
    conflict
  );

  pass('Pagamento concorrente blocca eliminazione');

  await rollback(y);
  await commit(x);

  await begin(y);

  await assert.rejects(
    ()=>remove(y,f1),
    protectedHistory
  );

  pass('Pagamento confermato protegge prenotazione');

  await rollback(y);

  assert.equal(await bookingCount(f1),1);
  assert.equal(await paymentCount(f1),1);

  pass('Storico finanziario preservato dopo COMMIT');

  // SCENARIO 2: pagamento prima, ROLLBACK.

  const f2 = fixtures[1];

  await begin(x);
  await legacy(x,f2);

  await begin(y);

  await assert.rejects(
    ()=>remove(y,f2),
    conflict
  );

  pass('Conflitto prima del rollback pagamento');

  await rollback(y);
  await rollback(x);

  await begin(y);

  const deleted2 = await remove(y,f2);

  assert.equal(deleted2.rowCount,1);

  await commit(y);

  pass('Eliminazione consentita dopo rollback pagamento');

  assert.equal(await bookingCount(f2),0);
  assert.equal(await paymentCount(f2),0);

  pass('Nessun pagamento residuo');

  // SCENARIO 3: eliminazione prima, ROLLBACK.

  const f3 = fixtures[2];

  await begin(x);

  const deleted3 = await remove(x,f3);

  assert.equal(deleted3.rowCount,1);

  await begin(y);

  await assert.rejects(
    ()=>legacy(y,f3),
    conflict
  );

  pass('Eliminazione concorrente blocca pagamento');

  await rollback(y);
  await rollback(x);

  await begin(y);
  await legacy(y,f3);
  await commit(y);

  pass('Pagamento consentito dopo rollback eliminazione');

  assert.equal(await bookingCount(f3),1);
  assert.equal(await paymentCount(f3),1);

  pass('Prenotazione e pagamento coerenti');

  // SCENARIO 4: eliminazione prima, COMMIT.

  const f4 = fixtures[3];

  await begin(x);

  const deleted4 = await remove(x,f4);

  assert.equal(deleted4.rowCount,1);

  await begin(y);

  await assert.rejects(
    ()=>legacy(y,f4),
    conflict
  );

  pass('Pagamento bloccato durante eliminazione');

  await rollback(y);
  await commit(x);

  await begin(y);

  await assert.rejects(
    ()=>legacy(y,f4),
    e => e.code === 'P0001' &&
         e.message === 'AR_EXCLUSIVITY_BOOKING_NOT_FOUND'
  );

  pass('Pagamento su prenotazione eliminata vietato');

  await rollback(y);

  assert.equal(await bookingCount(f4),0);
  assert.equal(await paymentCount(f4),0);

  pass('Nessun pagamento orfano');

  // Verifica finale.

  assert.equal(await paymentCount(f1),1);
  assert.equal(await paymentCount(f2),0);
  assert.equal(await paymentCount(f3),1);
  assert.equal(await paymentCount(f4),0);

  pass('Integrita finanziaria quattro scenari confermata');

  const balance = await getWalletBalance(c,a);

  assert.equal(balance.balanceCents,50000);
  assert.equal(balance.reservedCents,0);
  assert.equal(balance.availableCents,50000);

  pass('Wallet non coinvolto e saldo invariato');

  assert.equal(passed,15);

  console.log('RISULTATO '+passed+'/15 PASS');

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
