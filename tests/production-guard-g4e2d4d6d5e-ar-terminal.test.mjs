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

const {captureWallet,releaseWallet} =
  await import('../services/payments/wallet-capture.service.js');

const inspect = id =>
  inspectAccountFinancialStatus(c,id);

const createPayment = async () => {
  await deferred();

  const gid = await group(a);

  await authorizeArWalletTx(c,{
    userId:a,
    groupId:gid
  });

  return (await c.query(`
    SELECT *
    FROM public.ar_pagamenti
    WHERE ar_group_id=$1
  `,[gid])).rows[0];
};

const changeState = (id,state) => c.query(`
  UPDATE public.ar_pagamenti
  SET stato=$2
  WHERE id=$1
`,[id,state]);

const capture = async (p,amount) => {
  await changeState(p.id,'cattura_in_corso');

  await captureWallet(c,{
    userId:a,
    reservationId:p.wallet_reservation_id,
    amountCents:amount
  });

  await c.query(`
    UPDATE public.ar_pagamenti
    SET stato='catturato',
        importo_catturato_cents=$2
    WHERE id=$1
  `,[p.id,amount]);

  await flush();
};

// SCENARIO 1: cattura integrale.

const p1 = await createPayment();

let r = await inspect(a);

assert.equal(r.arOpen,1);
pass('Autorizzazione A/R rilevata');

assert.equal(r.wallet.reservedCents,12000);
pass('Riserva iniziale 120 euro');

await capture(p1,12000);

pass('Cattura integrale coerente con vincoli SQL');

r = await inspect(a);

assert.equal(r.arOpen,0);
pass('Pagamento catturato non conteggiato come aperto');

assert.equal(r.wallet.balanceCents,38000);
pass('Saldo contabile dopo cattura: 380 euro');

assert.equal(r.wallet.reservedCents,0);
pass('Riserva integralmente chiusa');

assert.equal(r.wallet.availableCents,38000);
pass('Disponibilita dopo cattura corretta');

assert.deepEqual(r.blockers,[
  'WALLET_BALANCE_NOT_ZERO'
]);
pass('Saldo residuo ancora protetto');

// SCENARIO 2: cattura parziale.

const p2 = await createPayment();

r = await inspect(a);

assert.equal(r.wallet.availableCents,26000);
pass('Seconda autorizzazione correttamente riservata');

await capture(p2,9000);

pass('Cattura parziale coerente con vincoli SQL');

r = await inspect(a);

assert.equal(r.wallet.balanceCents,29000);
pass('Saldo contabile dopo cattura parziale: 290 euro');

assert.equal(r.wallet.reservedCents,0);
pass('Residuo non catturato liberato');

assert.equal(r.wallet.availableCents,29000);
pass('Disponibilita finale dopo cattura parziale');

assert.equal(r.arOpen,0);
pass('Nessun pagamento A/R aperto dopo cattura');

// SCENARIO 3: scadenza con rilascio.

const p3 = await createPayment();

await releaseWallet(c,{
  userId:a,
  reservationId:p3.wallet_reservation_id
});

await changeState(p3.id,'scaduto');

await flush();

pass('Scadenza con rilascio coerente');

r = await inspect(a);

assert.equal(r.arOpen,0);
pass('Pagamento scaduto non conteggiato');

assert.equal(r.wallet.reservedCents,0);
pass('Nessuna riserva dopo scadenza');

assert.equal(r.wallet.balanceCents,29000);
pass('Scadenza senza addebiti');

// SCENARIO 4: riconciliazione.

const p4 = await createPayment();

await changeState(p4.id,'riconciliazione');

await flush();

r = await inspect(a);

assert.equal(r.arOpen,1);
pass('Pagamento in riconciliazione rilevato');

assert.ok(r.blockers.includes('AR_PAYMENTS_OPEN'));
pass('Riconciliazione blocca controllo finanziario');

assert.equal(r.wallet.reservedCents,12000);
pass('Riserva preservata durante riconciliazione');

// Risoluzione simulata mediante annullamento.

await deferred();

await releaseWallet(c,{
  userId:a,
  reservationId:p4.wallet_reservation_id
});

await changeState(p4.id,'annullato');

await flush();

r = await inspect(a);

assert.equal(r.arOpen,0);
assert.equal(r.wallet.reservedCents,0);
pass('Riconciliazione chiusa coerentemente');

// Integrita finale.

assert.equal(Number((await c.query(`
  SELECT count(*) AS n
  FROM public.transazioni_wallet
  WHERE utente_id=$1
    AND tipo='CATTURA_RISERVA'
`,[a])).rows[0].n),2);

pass('Due sole catture contabilizzate');

assert.equal(r.wallet.balanceCents,29000);
assert.equal(r.wallet.availableCents,29000);
pass('Saldo finale coerente');

assert.equal((await inspect(b)).financialChecksPassed,true);
pass('Account indipendente non coinvolto');

} finally {
  try {
    await c.query('ROLLBACK');
    console.log('ROLLBACK ESEGUITO');
  } finally {
    await c.end();
  }
}

assert.equal(passed,25);
console.log('RISULTATO '+passed+'/25 PASS');
