
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {
  claimBookingIdempotencyTx
} from '../services/payments/booking-idempotency.service.js';

test('Booking Cancellation Concurrency V1',async t=>{

  const url = new URL(process.env.DATABASE_URL);

  assert.equal(url.hostname,'127.0.0.1');

  url.pathname='/turentu_wallet_concurrency_test';

  const clients = [];

  try {

    for(let i=0;i<3;i++){

      const c = new pg.Client({
        connectionString:url.toString()
      });

      await c.connect();
      clients.push(c);

      const v = (await c.query(`
        SELECT current_database() AS db,
               host(inet_server_addr()) AS host
      `)).rows[0];

      assert.equal(v.db,'turentu_wallet_concurrency_test');
      assert.equal(v.host,'127.0.0.1');
    }

    const [a,b,observer] = clients;

    const fixture = (await observer.query(`
      SELECT b.cliente_id
      FROM booking_idempotency b
      JOIN utente u ON u.id=b.cliente_id
      WHERE u.ambiente_operativo='test'
      LIMIT 1
    `)).rows[0];

    assert.ok(fixture);

    const userId = fixture.cliente_id;

    const begin = async c=>{

      await c.query(
        'BEGIN ISOLATION LEVEL READ COMMITTED'
      );

      await c.query(
        "SET LOCAL lock_timeout='1000ms'"
      );

      await c.query(
        "SET LOCAL statement_timeout='5000ms'"
      );
    };

    const cancel = (c,key)=>c.query(`
      INSERT INTO booking_attempt_cancellations
        (cliente_id,idempotency_key)
      VALUES ($1,$2)
    `,[userId,key]);

    const claim = (c,key)=>
      claimBookingIdempotencyTx(c,{
        userId,
        key,
        method:'wallet',
        body:{
          type:'privata',
          prezzo:50,
          usaWallet:true,
          slots:[{id:'concurrency-test'}]
        }
      });

    const state = async key=>
      (await observer.query(`
        SELECT
          EXISTS(
            SELECT 1
            FROM booking_attempt_cancellations
            WHERE cliente_id=$1
              AND idempotency_key=$2
          ) AS cancelled,
          EXISTS(
            SELECT 1
            FROM booking_idempotency
            WHERE cliente_id=$1
              AND idempotency_key=$2
          ) AS registered
      `,[userId,key])).rows[0];

    const snapshot = async ()=>
      (await observer.query(`
        SELECT count(*) AS movements,
               coalesce(sum(importo),0) AS balance
        FROM transazioni_wallet
        WHERE utente_id=$1
      `,[userId])).rows[0];

    const before = await snapshot();

    const reset = async ()=>{
      await a.query('ROLLBACK');
      await b.query('ROLLBACK');
    };

    await t.test(
      'Annullamento concorrente precede pagamento',
      async()=>{

        const key = randomUUID();

        try {

          await begin(a);
          await cancel(a,key);

          await begin(b);

          await assert.rejects(
            ()=>claim(b,key),
            {code:'55P03'}
          );

          await b.query('ROLLBACK');
          await a.query('COMMIT');

          await begin(b);

          await assert.rejects(
            ()=>claim(b,key),
            {
              code:'23514',
              message:'BOOKING_IDEMPOTENCY_CANCELLED'
            }
          );

          await b.query('ROLLBACK');

          assert.deepEqual(await state(key),{
            cancelled:true,
            registered:false
          });

        } finally {
          await reset();
        }
      }
    );

    await t.test(
      'Pagamento concorrente precede annullamento',
      async()=>{

        const key = randomUUID();

        try {

          await begin(a);

          const result = await claim(a,key);

          assert.equal(result.replay,false);

          await begin(b);

          await assert.rejects(
            ()=>cancel(b,key),
            {code:'55P03'}
          );

          await b.query('ROLLBACK');
          await a.query('COMMIT');

          await begin(b);

          await assert.rejects(
            ()=>cancel(b,key),
            {
              code:'23514',
              message:'BOOKING_CANCELLATION_REGISTERED_PAYMENT'
            }
          );

          await b.query('ROLLBACK');

          assert.deepEqual(await state(key),{
            cancelled:false,
            registered:true
          });

        } finally {
          await reset();
        }
      }
    );

    await t.test(
      'Rollback annullamento consente registrazione',
      async()=>{

        const key = randomUUID();

        try {

          await begin(a);
          await cancel(a,key);

          await begin(b);

          await assert.rejects(
            ()=>claim(b,key),
            {code:'55P03'}
          );

          await b.query('ROLLBACK');
          await a.query('ROLLBACK');

          await begin(b);

          const result = await claim(b,key);

          assert.equal(result.replay,false);

          await b.query('ROLLBACK');

          assert.deepEqual(await state(key),{
            cancelled:false,
            registered:false
          });

        } finally {
          await reset();
        }
      }
    );

    await t.test(
      'Rollback pagamento consente annullamento',
      async()=>{

        const key = randomUUID();

        try {

          await begin(a);
          await claim(a,key);

          await begin(b);

          await assert.rejects(
            ()=>cancel(b,key),
            {code:'55P03'}
          );

          await b.query('ROLLBACK');
          await a.query('ROLLBACK');

          await begin(b);

          const result = await cancel(b,key);

          assert.equal(result.rowCount,1);

          await b.query('COMMIT');

          assert.deepEqual(await state(key),{
            cancelled:true,
            registered:false
          });

        } finally {
          await reset();
        }
      }
    );

    await t.test(
      'Nessuna sovrapposizione registri',
      async()=>{

        const result = await observer.query(`
          SELECT count(*)::int AS conflicts
          FROM booking_attempt_cancellations c
          JOIN booking_idempotency b
            ON b.cliente_id=c.cliente_id
           AND b.idempotency_key=c.idempotency_key
        `);

        assert.equal(result.rows[0].conflicts,0);
      }
    );

    await t.test(
      'Nessun movimento Wallet generato',
      async()=>{

        assert.deepEqual(await snapshot(),before);
      }
    );

  } finally {

    for(const c of clients){

      await c.query('ROLLBACK').catch(()=>{});
      await c.end();
    }
  }
});
