
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {
  claimBookingIdempotencyTx,
  completeWalletBookingTx
} from '../services/payments/booking-idempotency.service.js';

import {
  inspectBookingPaymentStatus
} from '../services/payments/booking-payment-status.service.js';

import {
  cancelBookingAttemptTx
} from '../services/payments/booking-attempt-cancellation.service.js';

import {
  refundPrivatePendingWalletTx
} from '../services/payments/wallet-refund.service.js';

import {
  lockWalletUser
} from '../services/payments/wallet-balance.service.js';

test('Production Payment Status V2',async t=>{

  const url = new URL(process.env.DATABASE_URL);

  assert.equal(url.hostname,'127.0.0.1');

  url.pathname='/turentu_wallet_concurrency_test';

  const c = new pg.Client({
    connectionString:url.toString(),
    ssl:false
  });

  await c.connect();

  try{

    const db = (await c.query(`
      SELECT current_database() AS db,
             host(inet_server_addr()) AS host
    `)).rows[0];

    assert.equal(db.db,'turentu_wallet_concurrency_test');
    assert.equal(db.host,'127.0.0.1');

    await c.query(
      'BEGIN ISOLATION LEVEL READ COMMITTED'
    );

    await c.query(
      "SET LOCAL lock_timeout='2000ms'"
    );

    await c.query(
      "SET LOCAL statement_timeout='10000ms'"
    );

    const vehicle = (await c.query(`
      SELECT id
      FROM veicolo
      WHERE ambiente_operativo='test'
      ORDER BY id
      LIMIT 1
    `)).rows[0];

    assert.ok(vehicle,'Veicolo test necessario');

    async function fixture(expired=false){

      const userId = (await c.query(`
        INSERT INTO public.utente
          (nome,email,tipo,password,ambiente_operativo)
        VALUES
          ($1,$2,'cliente','test-disabled','test')
        RETURNING id
      `,[
        'PAYMENT STATUS V2 TEST',
        randomUUID()+'@example.invalid'
      ])).rows[0].id;

      await c.query(`
        INSERT INTO transazioni_wallet
          (utente_id,tipo,importo,riferimento_id)
        VALUES ($1,'RICARICA_WALLET',100,$2)
      `,[userId,randomUUID()]);

      const key = randomUUID();

      await lockWalletUser(c,userId);

      const claim = await claimBookingIdempotencyTx(
        c,{
          userId,key,method:'wallet',
          body:{
            type:'privata',
            prezzo:50,
            usaWallet:true,
            slots:[{id:'status-test'}]
          }
        }
      );

      const ref = claim.record.request_id;

      await c.query(`
        INSERT INTO transazioni_wallet
          (utente_id,tipo,importo,riferimento_id)
        VALUES ($1,'pagamento_corsa',-50,$2)
      `,[userId,ref]);

      const pending = (await c.query(`
        INSERT INTO pending (
          veicolo_id,cliente_id,start_datetime,
          durata,posti_richiesti,tipo_corsa,
          expires_at,stato,prezzo,
          request_id,payment_intent_id
        )
        VALUES (
          $1,$2,NOW()+INTERVAL '1 day',
          INTERVAL '30 minutes',1,'privata',
          CASE WHEN $5::boolean
            THEN NOW()-INTERVAL '1 minute'
            ELSE NOW()+INTERVAL '1 day'
          END,
          'pending',50,$3,$4
        )
        RETURNING id
      `,[
        vehicle.id,userId,ref,'wallet_'+ref,expired
      ])).rows[0];

      await completeWalletBookingTx(c,{
        userId,key,
        requestId:ref,
        pendingId:pending.id,
        amountCents:5000
      });

      return {
        userId,key,ref,pendingId:pending.id
      };
    }

    const active = await fixture();
    const expired = await fixture(true);
    const refunded = await fixture(true);

    const refund = await refundPrivatePendingWalletTx(
      c,refunded.pendingId,'expired'
    );

    assert.equal(refund.success,true);

    const inspect = f=>
      inspectBookingPaymentStatus(c,{
        userId:f.userId,key:f.key
      });

    const snapshot = async ()=>
      (await c.query(`
        SELECT
          (SELECT count(*) FROM booking_idempotency)
            AS registry,
          (SELECT count(*) FROM pending)
            AS pending,
          (SELECT count(*) FROM transazioni_wallet)
            AS ledger,
          (SELECT coalesce(sum(importo),0)
             FROM transazioni_wallet)
            AS balance
      `)).rows[0];

    const before = await snapshot();

    await t.test('Pagamento completato',async()=>{

      const s = await inspect(active);

      assert.equal(s.stato,'completata');
      assert.equal(s.definitivo,true);
      assert.equal(s.importoCents,5000);
      assert.equal(s.requestId,active.ref);
      assert.equal(s.pendingId,active.pendingId);
    });

    await t.test('Scadenza senza rimborso',async()=>{

      const s = await inspect(expired);

      assert.equal(s.stato,'rimborso_in_attesa');
      assert.equal(s.definitivo,false);
      assert.equal(s.nuovoPagamentoConsentito,false);
    });

    await t.test('Rimborso verificato',async()=>{

      const s = await inspect(refunded);

      assert.equal(s.stato,'rimborsata');
      assert.equal(s.definitivo,true);
      assert.equal(s.importoRimborsato,50);
      assert.equal(s.nuovoPagamentoConsentito,true);
    });

    await t.test('Chiave inesistente',async()=>{

      const s = await inspectBookingPaymentStatus(c,{
        userId:active.userId,
        key:randomUUID()
      });

      assert.equal(s.stato,'non_trovata');
      assert.equal(s.definitivo,false);
      assert.equal(s.nuovoPagamentoConsentito,false);
    });

    await t.test('Isolamento clienti',async()=>{

      const s = await inspectBookingPaymentStatus(c,{
        userId:expired.userId,
        key:active.key
      });

      assert.equal(s.stato,'non_trovata');
      assert.equal(s.requestId,undefined);
      assert.equal(s.importoCents,undefined);
    });

    await t.test('Chiave non valida',async()=>{

      await assert.rejects(
        ()=>inspectBookingPaymentStatus(c,{
          userId:active.userId,
          key:'invalid'
        }),
        {code:'BOOKING_IDEMPOTENCY_KEY_INVALID'}
      );
    });

    await t.test('20 consultazioni identiche',async()=>{

      const expected = await inspect(active);

      for(let i=0;i<20;i++){

        assert.deepEqual(
          await inspect(active),
          expected
        );
      }
    });

    await t.test('Consultazione senza movimenti',async()=>{

      assert.deepEqual(await snapshot(),before);
    });

    const cancellationKey = randomUUID();

    await t.test('Chiusura tentativo mai registrato',async()=>{

      const s = await cancelBookingAttemptTx(c,{
        userId:active.userId,
        key:cancellationKey
      });

      assert.equal(s.stato,'annullata');
      assert.equal(s.definitivo,true);
      assert.equal(s.nuovoPagamentoConsentito,true);
      assert.equal(s.alreadyCancelled,false);
    });

    await t.test('GET riconosce annullamento',async()=>{

      const s = await inspectBookingPaymentStatus(c,{
        userId:active.userId,
        key:cancellationKey
      });

      assert.equal(s.stato,'annullata');
      assert.equal(s.definitivo,true);
      assert.equal(s.nuovoPagamentoConsentito,true);
    });

    await t.test('Chiusura ripetuta idempotente',async()=>{

      const s = await cancelBookingAttemptTx(c,{
        userId:active.userId,
        key:cancellationKey
      });

      assert.equal(s.stato,'annullata');
      assert.equal(s.alreadyCancelled,true);
    });

    await t.test('Pagamento riuscito non annullabile',async()=>{

      const s = await cancelBookingAttemptTx(c,{
        userId:active.userId,
        key:active.key
      });

      assert.equal(s.stato,'completata');
      assert.equal(s.nuovoPagamentoConsentito,false);
    });

    await t.test('Rimborso consente chiusura',async()=>{

      const s = await cancelBookingAttemptTx(c,{
        userId:refunded.userId,
        key:refunded.key
      });

      assert.equal(s.stato,'rimborsata');
      assert.equal(s.nuovoPagamentoConsentito,true);
    });

    await t.test('Rimborso pendente blocca chiusura',async()=>{

      const s = await cancelBookingAttemptTx(c,{
        userId:expired.userId,
        key:expired.key
      });

      assert.equal(s.stato,'rimborso_in_attesa');
      assert.equal(s.nuovoPagamentoConsentito,false);
    });

    await t.test('Chiusure senza ulteriori addebiti',async()=>{

      assert.deepEqual(await snapshot(),before);
    });

    await t.test('Vincoli differiti verificati',async()=>{

      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    });

  }finally{

    await c.query('ROLLBACK').catch(()=>{});
    await c.end();

    console.log(
      'ROLLBACK COMPLETO - FIXTURE NON CONSERVATE'
    );
  }
});
