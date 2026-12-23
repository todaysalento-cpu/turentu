
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  refundPrivatePendingWalletTx
} from '../services/payments/wallet-refund.service.js';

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
let transaction = false;

function pass(name) {
  console.log('PASS '+(++passed)+' - '+name);
}

async function reject(operation,message) {
  await c.query('SAVEPOINT protection_test');

  let error;

  try {
    await operation();
  } catch(e) {
    error = e;
  } finally {
    await c.query(
      'ROLLBACK TO SAVEPOINT protection_test'
    );
    await c.query(
      'RELEASE SAVEPOINT protection_test'
    );
  }

  assert.ok(error,'Operazione non bloccata');
  assert.equal(error.code,'55000');
  assert.equal(error.message,message);
}

async function createUser() {
  return Number((await c.query(`
    INSERT INTO public.utente
      (nome,email,tipo,password,ambiente_operativo)
    VALUES ($1,$2,'cliente','test-disabled','test')
    RETURNING id
  `,[
    'PENDING PROTECTION TEST',
    randomUUID()+'@example.invalid'
  ])).rows[0].id);
}

async function fixture(user,{
  expired=false,
  wallet=true
}={}) {

  const ref = randomUUID();

  if(wallet) {
    await c.query(`
      INSERT INTO public.transazioni_wallet
        (utente_id,tipo,importo,riferimento_id)
      VALUES ($1,'pagamento_corsa',-35,$2)
    `,[user,ref]);
  }

  const result = await c.query(`
    INSERT INTO public.pending (
      veicolo_id,
      cliente_id,
      start_datetime,
      durata,
      posti_richiesti,
      tipo_corsa,
      expires_at,
      stato,
      prezzo,
      request_id,
      payment_intent_id,
      origine_address,
      destinazione_address
    )
    VALUES (
      6,$1,
      NOW()+INTERVAL '1 day',
      INTERVAL '30 minutes',
      1,'privata',
      NOW()+$2::interval,
      'pending',35,$3,$4,
      'Origine test',
      'Destinazione test'
    )
    RETURNING id
  `,[
    user,
    expired ? '-1 minute' : '15 minutes',
    ref,
    wallet ? 'wallet_'+ref : null
  ]);

  return {
    id:result.rows[0].id,
    ref
  };
}

async function updateState(id,state) {
  return c.query(`
    UPDATE public.pending
    SET stato=$2
    WHERE id=$1
  `,[id,state]);
}

async function balance(user) {
  return (await getWalletBalance(c,user)).balanceCents;
}

try {

  await c.connect();

  const db=(await c.query(`
    SELECT current_database() AS db,
           host(inet_server_addr()) AS host
  `)).rows[0];

  assert.equal(db.db,'turentu_wallet_concurrency_test');
  assert.equal(db.host,'127.0.0.1');

  pass('Database locale verificato');

  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  transaction=true;

  const sql=fs.readFileSync(
    'migrations/126_pending_financial_protection.sql',
    'utf8'
  ).trim()
   .replace(/^BEGIN;/i,'')
   .replace(/COMMIT;$/i,'');

  await c.query(sql);

  pass('Migrazione 126 temporanea');

  const vehicle=await c.query(`
    SELECT id FROM public.veicolo
    WHERE id=6
      AND ambiente_operativo='test'
      AND abilitato_commercialmente IS FALSE
  `);

  assert.equal(vehicle.rowCount,1);

  pass('Veicolo esclusivamente di test');

  const user=await createUser();
  const other=await createUser();

  await c.query(`
    INSERT INTO public.transazioni_wallet
      (utente_id,tipo,importo,riferimento_id)
    VALUES ($1,'RICARICA_WALLET',1000,$2)
  `,[user,randomUUID()]);

  const active=await fixture(user);

  await reject(
    ()=>c.query(
      'DELETE FROM public.pending WHERE id=$1',
      [active.id]
    ),
    'PENDING_WALLET_HISTORY_PROTECTED'
  );

  pass('Eliminazione richiesta Wallet bloccata');

  await reject(
    ()=>c.query(`
      UPDATE public.pending
      SET prezzo=50 WHERE id=$1
    `,[active.id]),
    'PENDING_WALLET_IDENTITY_IMMUTABLE'
  );

  pass('Modifica prezzo bloccata');

  await reject(
    ()=>c.query(`
      UPDATE public.pending
      SET cliente_id=$2 WHERE id=$1
    `,[active.id,other]),
    'PENDING_WALLET_IDENTITY_IMMUTABLE'
  );

  pass('Modifica cliente bloccata');

  await reject(
    ()=>c.query(`
      UPDATE public.pending
      SET request_id=$2 WHERE id=$1
    `,[active.id,randomUUID()]),
    'PENDING_WALLET_IDENTITY_IMMUTABLE'
  );

  pass('Modifica riferimento richiesta bloccata');

  await reject(
    ()=>c.query(`
      UPDATE public.pending
      SET payment_intent_id=NULL WHERE id=$1
    `,[active.id]),
    'PENDING_WALLET_IDENTITY_IMMUTABLE'
  );

  pass('Rimozione riferimento pagamento bloccata');

  await reject(
    ()=>c.query(`
      UPDATE public.pending
      SET tipo_corsa='condivisa' WHERE id=$1
    `,[active.id]),
    'PENDING_WALLET_IDENTITY_IMMUTABLE'
  );

  pass('Modifica tipologia bloccata');

  await reject(
    ()=>updateState(active.id,'rifiutata'),
    'PENDING_WALLET_REFUND_REQUIRED'
  );

  pass('Rifiuto senza rimborso bloccato');

  await reject(
    ()=>updateState(active.id,'processed'),
    'PENDING_WALLET_TRANSITION_BLOCKED'
  );

  pass('Transizione legacy non autorizzata bloccata');

  await updateState(active.id,'accettata');

  pass('Accettazione richiesta attiva consentita');

  await reject(
    ()=>updateState(active.id,'pending'),
    'PENDING_WALLET_TRANSITION_BLOCKED'
  );

  pass('Riattivazione richiesta accettata bloccata');

  const expired=await fixture(user,{expired:true});

  await reject(
    ()=>updateState(expired.id,'accettata'),
    'PENDING_WALLET_EXPIRED'
  );

  pass('Accettazione richiesta scaduta bloccata');

  const before=await balance(user);

  const refund=await refundPrivatePendingWalletTx(
    c,expired.id,'expired'
  );

  assert.equal(refund.success,true);
  assert.equal(await balance(user),before+3500);

  pass('Rimborso compatibile con migrazione 126');

  const replay=await refundPrivatePendingWalletTx(
    c,expired.id,'expired'
  );

  assert.equal(replay.alreadyRefunded,true);
  assert.equal(await balance(user),before+3500);

  pass('Rimborso ripetuto idempotente');

  await reject(
    ()=>updateState(expired.id,'pending'),
    'PENDING_WALLET_ALREADY_REFUNDED'
  );

  pass('Riattivazione richiesta rimborsata bloccata');

  await reject(
    ()=>updateState(expired.id,'accettata'),
    'PENDING_WALLET_ALREADY_REFUNDED'
  );

  pass('Accettazione dopo rimborso bloccata');

  await reject(
    ()=>c.query(
      'DELETE FROM public.pending WHERE id=$1',
      [expired.id]
    ),
    'PENDING_WALLET_HISTORY_PROTECTED'
  );

  pass('Storico richiesta rimborsata protetto');

  await c.query(`
    UPDATE public.pending
    SET origine_address=NULL,
        destinazione_address=NULL
    WHERE id=$1
  `,[expired.id]);

  pass('Anonimizzazione indirizzi consentita');

  const ordinary=await fixture(user,{wallet:false});

  await updateState(ordinary.id,'rifiutata');

  const deleted=await c.query(`
    DELETE FROM public.pending WHERE id=$1
  `,[ordinary.id]);

  assert.equal(deleted.rowCount,1);

  pass('Compatibilita richieste non Wallet');

  await reject(
    ()=>c.query('TRUNCATE public.pending CASCADE'),
    'PENDING_FINANCIAL_TRUNCATE_BLOCKED'
  );

  pass('TRUNCATE bloccato');

  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  pass('Vincoli PostgreSQL verificati');

  assert.equal(passed,23);

  console.log('RISULTATO '+passed+'/23 PASS');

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
