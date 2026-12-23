
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {
  claimBookingIdempotencyTx
} from '../services/payments/booking-idempotency.service.js';

test('Production Booking Cancellation V1', async t => {

  const url = new URL(process.env.DATABASE_URL);

  assert.equal(url.hostname,'127.0.0.1');

  url.pathname='/turentu_wallet_concurrency_test';

  const c = new pg.Client({
    connectionString:url.toString()
  });

  await c.connect();

  try {

    const v = (await c.query(`
      SELECT
        current_database() AS db,
        host(inet_server_addr()) AS host
    `)).rows[0];

    assert.equal(v.db,'turentu_wallet_concurrency_test');
    assert.equal(v.host,'127.0.0.1');

    await c.query(
      'BEGIN ISOLATION LEVEL READ COMMITTED'
    );

    await c.query(
      "SET LOCAL lock_timeout='2000ms'"
    );

    const users = (await c.query(`
      SELECT DISTINCT b.cliente_id AS id
      FROM booking_idempotency b
      JOIN utente u ON u.id=b.cliente_id
      WHERE u.ambiente_operativo='test'
      ORDER BY 1
      LIMIT 2
    `)).rows;

    assert.equal(users.length,2);

    const userId = users[0].id;
    const otherId = users[1].id;
    const cancelledKey = randomUUID();
    const activeKey = randomUUID();

    const cancel = (owner,key) => c.query(`
      INSERT INTO booking_attempt_cancellations
        (cliente_id,idempotency_key)
      VALUES ($1,$2)
    `,[owner,key]);

    const claim = (owner,key) =>
      claimBookingIdempotencyTx(c,{
        userId:owner,
        key,
        method:'wallet',
        body:{
          type:'privata',
          prezzo:50,
          usaWallet:true,
          slots:[{id:'test-slot'}]
        }
      });

    const rejected = async (operation,code,message) => {

      await c.query('SAVEPOINT expected_failure');

      try {
        await assert.rejects(operation,error=>{
          assert.equal(error.code,code);

          if(message) {
            assert.equal(error.message,message);
          }

          return true;
        });
      } finally {
        await c.query(
          'ROLLBACK TO SAVEPOINT expected_failure'
        );
        await c.query(
          'RELEASE SAVEPOINT expected_failure'
        );
      }
    };

    const snapshot = async () =>
      (await c.query(`
        SELECT
          count(*) AS movements,
          coalesce(sum(importo),0) AS balance
        FROM transazioni_wallet
      `)).rows[0];

    const before = await snapshot();

    await t.test('Annullamento chiave nuova',async()=>{

      const result = await cancel(
        userId,cancelledKey
      );

      assert.equal(result.rowCount,1);
    });

    await t.test('Addebito tardivo impedito',async()=>{

      await rejected(
        ()=>claim(userId,cancelledKey),
        '23514',
        'BOOKING_IDEMPOTENCY_CANCELLED'
      );
    });

    await t.test('Nessun registro pagamento creato',async()=>{

      const result = await c.query(`
        SELECT *
        FROM booking_idempotency
        WHERE cliente_id=$1
          AND idempotency_key=$2
      `,[userId,cancelledKey]);

      assert.equal(result.rowCount,0);
    });

    await t.test('Chiave isolata per cliente',async()=>{

      const result = await claim(
        otherId,cancelledKey
      );

      assert.equal(result.replay,false);
    });

    await t.test('Nuovo pagamento con altra chiave',async()=>{

      const result = await claim(
        userId,activeKey
      );

      assert.equal(result.replay,false);
    });

    await t.test('Annullamento pagamento registrato impedito',async()=>{

      await rejected(
        ()=>cancel(userId,activeKey),
        '23514',
        'BOOKING_CANCELLATION_REGISTERED_PAYMENT'
      );
    });

    await t.test('Annullamento pagamento completato impedito',async()=>{

      const existing = (await c.query(`
        SELECT idempotency_key
        FROM booking_idempotency
        WHERE cliente_id=$1
          AND stato='completata'
        LIMIT 1
      `,[userId])).rows[0];

      assert.ok(existing);

      await rejected(
        ()=>cancel(
          userId,existing.idempotency_key
        ),
        '23514',
        'BOOKING_CANCELLATION_REGISTERED_PAYMENT'
      );
    });

    await t.test('Duplicazione annullamento impedita',async()=>{

      await rejected(
        ()=>cancel(userId,cancelledKey),
        '23505'
      );
    });

    await t.test('Modifica storico impedita',async()=>{

      await rejected(
        ()=>c.query(`
          UPDATE booking_attempt_cancellations
          SET created_at=NOW()
          WHERE cliente_id=$1
            AND idempotency_key=$2
        `,[userId,cancelledKey]),
        '55000',
        'BOOKING_CANCELLATION_HISTORY_PROTECTED'
      );
    });

    await t.test('Eliminazione storico impedita',async()=>{

      await rejected(
        ()=>c.query(`
          DELETE FROM booking_attempt_cancellations
          WHERE cliente_id=$1
            AND idempotency_key=$2
        `,[userId,cancelledKey]),
        '55000',
        'BOOKING_CANCELLATION_HISTORY_PROTECTED'
      );
    });

    await t.test('Truncate impedito',async()=>{

      await rejected(
        ()=>c.query(
          'TRUNCATE booking_attempt_cancellations'
        ),
        '55000',
        'BOOKING_CANCELLATION_HISTORY_PROTECTED'
      );
    });

    await t.test('Nessun movimento finanziario',async()=>{

      assert.deepEqual(
        await snapshot(),
        before
      );
    });

  } finally {

    await c.query('ROLLBACK').catch(()=>{});
    await c.end();

    console.log(
      'ROLLBACK ESEGUITO - NESSUN ADDEBITO'
    );
  }
});
