
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  inspectPrivateWalletSettlementTx
} from '../services/payments/wallet-settlement-guard.service.js';

import {
  contabilizzaPagamento
} from '../services/payments/contabilizzazione.service.js';

import {
  getWalletBalance
} from '../services/payments/wallet-balance.service.js';

const url = new URL(process.env.DATABASE_URL);

assert.equal(url.hostname,'127.0.0.1');

url.pathname = '/turentu_wallet_concurrency_test';

const c = new pg.Client({
  connectionString:url.toString(),
  ssl:false
});

let passed = 0;
let fixtureSequence = 0;
let transaction = false;

function pass(name) {
  console.log('PASS '+(++passed)+' - '+name);
}

async function reject(operation,code) {

  await c.query('SAVEPOINT settlement_test');

  let error;

  try {
    await operation();
  } catch(e) {
    error=e;
  } finally {
    await c.query(
      'ROLLBACK TO SAVEPOINT settlement_test'
    );
    await c.query(
      'RELEASE SAVEPOINT settlement_test'
    );
  }

  assert.ok(error,'Operazione non bloccata');
  assert.equal(error.code,code);
}

async function createUser() {

  const result = await c.query(`
    INSERT INTO public.utente
      (nome,email,tipo,password,ambiente_operativo)
    VALUES ($1,$2,'cliente','test-disabled','test')
    RETURNING id
  `,[
    'WALLET SETTLEMENT TEST',
    randomUUID()+'@example.invalid'
  ]);

  const id = result.rows[0].id;

  await c.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id,tipo,importo,riferimento_id)
    VALUES ($1,'RICARICA_WALLET',1000,$2)
  `,[id,randomUUID()]);

  return id;
}

async function fixture({
  debit=true,
  wrongOwner=false,
  paymentAmount=50,
  bookingAmount=50,
  pendingAmount=50,
  rideType='privata',
  pendingState='accettata',
  paymentState='autorizzazione',
  duplicatePending=false,
  refunded=false,
  invalidReference=false
}={}) {

  const user = await createUser();
  const startAt = new Date(Date.now()+86400000+(++fixtureSequence)*3600000).toISOString();

  const ref = randomUUID();

  const intent = invalidReference
    ? 'wallet_invalid'
    : 'wallet_'+ref;

  if(debit) {

    const debitOwner = wrongOwner
      ? await createUser()
      : user;

    await c.query(`
      INSERT INTO public.transazioni_wallet
        (utente_id,tipo,importo,riferimento_id)
      VALUES ($1,'pagamento_corsa',-50,$2)
    `,[debitOwner,ref]);
  }

  const ride = (await c.query(`
    INSERT INTO public.corse (
      veicolo_id,start_datetime,tipo_corsa,
      durata,stato,posti_totali,posti_disponibili,distanza
    )
    VALUES (
      6,$2::timestamptz,$1,
      INTERVAL '30 minutes','accettata',4,3,10
    )
    RETURNING id
  `,[rideType,startAt])).rows[0].id;

  // WALLET_SETTLEMENT_FIXTURE_V3
  let trattaId = null;

  if(rideType === 'condivisa') {

    const arrivalAt = new Date(
      new Date(startAt).getTime()+1800000
    ).toISOString();

    await c.query(`
      UPDATE public.corse
      SET arrivo_datetime=$2,
          posti_prenotati=0,
          posti_disponibili=posti_totali
      WHERE id=$1
    `,[ride,arrivalAt]);

    const tratta = await c.query(`
      INSERT INTO public.corse_tratte (
        corsa_id,
        direzione,
        distanza_km,
        durata_secondi,
        partenza_prevista,
        arrivo_previsto,
        stato_temporale
      )
      VALUES (
        $1,'andata',10,1800,
        $2,$3,'programmato'
      )
      RETURNING id
    `,[ride,startAt,arrivalAt]);

    trattaId = tratta.rows[0].id;
  }

  const booking = (await c.query(`
    INSERT INTO public.prenotazioni (
      corsa_id,cliente_id,posti_prenotati,
      posti_richiesti,prezzo_totale,start_offset,end_offset,km_utente,tratta_id
    )
    VALUES ($1,$2,1,1,$3,0,$4,10,$5)
    RETURNING id
  `,[ride,user,bookingAmount,rideType === 'condivisa' ? 10000 : 10,trattaId])).rows[0].id;

  async function createPending() {

    return c.query(`
      INSERT INTO public.pending (
        veicolo_id,cliente_id,corsa_id,
        start_datetime,durata,posti_richiesti,
        tipo_corsa,expires_at,stato,prezzo,
        request_id,payment_intent_id
      )
      VALUES (
        6,$1,$2,$7::timestamptz,
        INTERVAL '30 minutes',1,'privata',
        NOW()+INTERVAL '15 minutes',
        $3,$4,$5,$6
      )
      RETURNING id
    `,[
      user,ride,pendingState,
      pendingAmount,ref,intent,startAt
    ]);
  }

  const pending = (await createPending()).rows[0].id;

  if(duplicatePending) {
    await createPending();
  }

  const payment = (await c.query(`
    INSERT INTO public.pagamenti (
      prenotazione_id,corsa_id,importo,
      stato,stripe_payment_intent,
      tipo_corsa,currency
    )
    VALUES ($1,$2,$3,$4,$5,$6,'eur')
    RETURNING id
  `,[
    booking,ride,paymentAmount,
    paymentState,intent,rideType
  ])).rows[0].id;

  if(refunded) {

    await c.query(`
      INSERT INTO public.transazioni_wallet
        (utente_id,tipo,importo,riferimento_id)
      VALUES ($1,'RIMBORSO_CORSA',50,$2)
    `,[user,ref]);
  }

  return {
    user,ref,pending,
    pagamentoId:payment,
    prenotazioneId:booking,
    corsaId:ride
  };
}

async function inspect(f) {
  return inspectPrivateWalletSettlementTx(c,f);
}

try {

  await c.connect();

  const db = (await c.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `)).rows[0];

  assert.equal(db.db,'turentu_wallet_concurrency_test');
  assert.equal(db.host,'127.0.0.1');

  pass('Database esclusivamente locale');

  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  transaction=true;

  const vehicle = await c.query(`
    SELECT id FROM public.veicolo
    WHERE id=6
      AND ambiente_operativo='test'
      AND abilitato_commercialmente IS FALSE
  `);

  assert.equal(vehicle.rowCount,1);

  pass('Veicolo sintetico non commerciale');

  const valid = await fixture();

  const result = await inspect(valid);

  assert.equal(result.success,true);
  assert.equal(result.amountInCents,5000);
  assert.equal(result.importoFinale,50);
  assert.equal(result.alreadyPaid,false);

  pass('Addebito originale verificato');

  const balanceBefore =
    await getWalletBalance(c,valid.user);

  await inspect(valid);

  const balanceAfter =
    await getWalletBalance(c,valid.user);

  assert.equal(
    balanceBefore.balanceCents,
    balanceAfter.balanceCents
  );

  pass('Verifica senza nuovi addebiti');

  const missing = await fixture({debit:false});

  await reject(
    ()=>inspect(missing),
    'WALLET_SETTLEMENT_DEBIT_CONFLICT'
  );

  pass('Addebito mancante bloccato');

  const wrongOwner = await fixture({wrongOwner:true});

  await reject(
    ()=>inspect(wrongOwner),
    'WALLET_SETTLEMENT_DEBIT_OWNER_CONFLICT'
  );

  pass('Intestatario differente bloccato');

  const wrongPayment = await fixture({
    paymentAmount:60
  });

  await reject(
    ()=>inspect(wrongPayment),
    'WALLET_SETTLEMENT_AMOUNT_CONFLICT'
  );

  pass('Importo pagamento incoerente bloccato');

  const wrongBooking = await fixture({
    bookingAmount:45
  });

  await reject(
    ()=>inspect(wrongBooking),
    'WALLET_SETTLEMENT_AMOUNT_CONFLICT'
  );

  pass('Importo prenotazione incoerente bloccato');

  const wrongPending = await fixture({
    pendingAmount:55
  });

  await reject(
    ()=>inspect(wrongPending),
    'WALLET_SETTLEMENT_AMOUNT_CONFLICT'
  );

  pass('Importo richiesta incoerente bloccato');

  const nullBooking = await fixture({
    bookingAmount:null
  });

  await reject(
    ()=>inspect(nullBooking),
    'WALLET_SETTLEMENT_INVALID_AMOUNT'
  );

  pass('Prezzo prenotazione mancante bloccato');

  const refunded = await fixture({refunded:true});

  await reject(
    ()=>inspect(refunded),
    'WALLET_SETTLEMENT_ALREADY_REFUNDED'
  );

  pass('Contabilizzazione dopo rimborso bloccata');

  const duplicate = await fixture({
    duplicatePending:true
  });

  await reject(
    ()=>inspect(duplicate),
    'WALLET_SETTLEMENT_PENDING_CONFLICT'
  );

  pass('Richieste duplicate bloccate');

  const shared = await fixture({
    rideType:'condivisa'
  });

  await reject(
    ()=>inspect(shared),
    'WALLET_SETTLEMENT_UNSUPPORTED_SERVICE'
  );

  pass('Servizio condiviso escluso');

  const notAccepted = await fixture({
    pendingState:'pending'
  });

  await reject(
    ()=>inspect(notAccepted),
    'WALLET_SETTLEMENT_PENDING_STATE'
  );

  pass('Richiesta non accettata bloccata');

  const malformed = await fixture({
    invalidReference:true
  });

  await reject(
    ()=>inspect(malformed),
    'WALLET_SETTLEMENT_INVALID_REFERENCE'
  );

  pass('Riferimento Wallet non valido bloccato');

  await reject(
    ()=>inspect({
      ...valid,
      corsaId:missing.corsaId
    }),
    'WALLET_SETTLEMENT_PAYMENT_NOT_FOUND'
  );

  pass('Corsa differente bloccata');

  // Simulazione acquisizione contabile.

  await c.query(`
    UPDATE public.pagamenti
    SET stato='pagato'
    WHERE id=$1
  `,[valid.pagamentoId]);

  const paid = await inspect(valid);

  assert.equal(paid.alreadyPaid,true);

  pass('Pagamento acquisito nuovamente verificato');

  const competence = await contabilizzaPagamento(
    c,valid.pagamentoId
  );

  assert.equal(competence.commissione,7.5);
  assert.equal(competence.guadagno_autista,42.5);

  pass('Commissione 15% e competenza 85%');

  const replay = await contabilizzaPagamento(
    c,valid.pagamentoId
  );

  assert.deepEqual(replay,competence);

  pass('Contabilizzazione ripetuta idempotente');

  const stored = (await c.query(`
    SELECT importo,commissione,guadagno_autista
    FROM public.pagamenti
    WHERE id=$1
  `,[valid.pagamentoId])).rows[0];

  assert.equal(Number(stored.importo),50);
  assert.equal(Number(stored.commissione),7.5);
  assert.equal(Number(stored.guadagno_autista),42.5);

  pass('Importi contabili persistiti correttamente');

  const finalBalance =
    await getWalletBalance(c,valid.user);

  assert.equal(finalBalance.balanceCents,95000);

  pass('Nessun secondo addebito cliente');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli PostgreSQL verificati');

  assert.equal(passed,22);

  console.log('RISULTATO '+passed+'/22 PASS');

} finally {

  try {

    if(transaction) {
      await c.query('ROLLBACK');
      console.log('ROLLBACK ESEGUITO');
    }

  } finally {
    await c.end();
  }
}
