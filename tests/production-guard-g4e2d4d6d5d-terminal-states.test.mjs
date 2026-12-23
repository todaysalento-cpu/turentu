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


await c.query('SET LOCAL lock_timeout=5000');
await c.query('SET LOCAL statement_timeout=15000');
await deferred();

const {inspectAccountFinancialStatus} =
  await import('../services/payments/account-financial-guard.service.js');

const {releaseWallet} =
  await import('../services/payments/wallet-capture.service.js');

const inspect = id =>
  inspectAccountFinancialStatus(c,id);

// Cliente b: nessun saldo Wallet.

let r = await inspect(b);

assert.equal(r.financialChecksPassed,true);
pass('Cliente inizialmente senza pendenze');

// Corsa sintetica.

const rideId = Number((await c.query(`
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
`,[rideId])).rows[0].id;

const bookingId = Number((await c.query(`
  INSERT INTO public.prenotazioni(
    corsa_id,cliente_id,posti_prenotati,
    posti_richiesti,prezzo_totale,tratta_id,
    start_offset,end_offset,km_utente,
    start_index_polyline,end_index_polyline
  )
  VALUES($1,$2,1,1,60,$3,0,20000,20,0,1)
  RETURNING id
`,[rideId,b,trattaId])).rows[0].id);

pass('Prenotazione legacy sintetica creata');

// Pagamento legacy.

const paymentId = Number((await c.query(`
  INSERT INTO public.pagamenti(
    prenotazione_id,importo,currency,
    stato,tipo_corsa
  )
  VALUES($1,60,'eur','pendente','condivisa')
  RETURNING id
`,[bookingId])).rows[0].id);

const states = [
  ['pendente',true],
  ['autorizzazione',true],
  ['fallito',true],
  ['pagato',false],
  ['rimborsato',false],
  ['annullato',false]
];

for(const [state,blocked] of states){

  await c.query('SAVEPOINT legacy_state');

  try {
    await c.query(`
      UPDATE public.pagamenti
      SET stato=$2
      WHERE id=$1
    `,[paymentId,state]);

    r = await inspect(b);

    assert.equal(r.legacyOpen,blocked?1:0);

    assert.equal(
      r.blockers.includes('LEGACY_PAYMENTS_OPEN'),
      blocked
    );

    assert.equal(
      r.financialChecksPassed,
      !blocked
    );

    pass('Legacy '+state+' classificato correttamente');

  } finally {
    await c.query('ROLLBACK TO SAVEPOINT legacy_state');
    await c.query('RELEASE SAVEPOINT legacy_state');
  }
}

// Cliente a: Wallet da 500 euro.

r = await inspect(a);

assert.equal(r.wallet.balanceCents,50000);
pass('Saldo Wallet iniziale preservato');

// Autorizzazione unificata A/R.

const gid = await group(a);

await authorizeArWalletTx(c,{
  userId:a,
  groupId:gid
});

const payment = (await c.query(`
  SELECT id,wallet_reservation_id,stato
  FROM public.ar_pagamenti
  WHERE ar_group_id=$1
`,[gid])).rows[0];

assert.equal(payment.stato,'autorizzato');
pass('Pagamento A/R autorizzato');

r = await inspect(a);

assert.equal(r.arOpen,1);
assert.ok(r.blockers.includes('AR_PAYMENTS_OPEN'));
pass('Pagamento A/R aperto blocca account');

assert.equal(r.wallet.reservedCents,12000);
pass('Riserva A/R da 120 euro rilevata');

// Annullamento finanziario simulato.

await releaseWallet(c,{
  userId:a,
  reservationId:payment.wallet_reservation_id
});

await c.query(`
  UPDATE public.ar_pagamenti
  SET stato='annullato'
  WHERE id=$1
`,[payment.id]);

await c.query(`
  UPDATE public.ar_gruppi
  SET stato='annullato'
  WHERE id=$1
`,[gid]);

await flush();

pass('Coerenza pagamento e riserva verificata');

r = await inspect(a);

assert.equal(r.arOpen,0);
pass('Pagamento A/R annullato non conteggiato');

assert.equal(r.reservationsOpen,0);
assert.equal(r.wallet.reservedCents,0);
pass('Nessuna riserva A/R residua');

assert.equal(r.wallet.availableCents,50000);
pass('Disponibilita Wallet ripristinata');

assert.deepEqual(r.blockers,[
  'WALLET_BALANCE_NOT_ZERO'
]);
pass('Saldo residuo continua a bloccare account');

assert.equal(Number((await c.query(`
  SELECT count(*) AS n
  FROM public.transazioni_wallet
  WHERE utente_id=$1
`,[a])).rows[0].n),1);

pass('Nessun movimento contabile aggiuntivo');

r = await inspect(b);

assert.equal(r.legacyOpen,1);
assert.equal(r.arOpen,0);
pass('Separazione finanziaria tra clienti preservata');

} finally {
  try {
    await c.query('ROLLBACK');
    console.log('ROLLBACK ESEGUITO');
  } finally {
    await c.end();
  }
}

assert.equal(passed,19);
console.log('RISULTATO '+passed+'/19 PASS');
