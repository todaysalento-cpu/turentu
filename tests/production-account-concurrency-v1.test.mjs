
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

import {
  lockActiveAccountTx
} from '../services/auth/active-account-lock.service.js';

import {
  removeAccountTx
} from '../services/auth/account-lifecycle.service.js';

import {
  lockWalletUser
} from '../services/payments/wallet-balance.service.js';

test('Production Account Concurrency V1',async t=>{

  const url=new URL(process.env.DATABASE_URL);

  assert.equal(url.hostname,'127.0.0.1');

  url.pathname='/turentu_wallet_concurrency_test';

  const pool=new pg.Pool({
    connectionString:url.toString(),
    ssl:false,
    max:3
  });

  const a=await pool.connect();
  const b=await pool.connect();

  const userId=147;

  const begin=async db=>{
    await db.query(
      'BEGIN ISOLATION LEVEL READ COMMITTED'
    );

    await db.query(
      "SET LOCAL lock_timeout='2s'"
    );

    await db.query(
      "SET LOCAL statement_timeout='10s'"
    );
  };

  const rollback=async()=>{
    await a.query('ROLLBACK');
    await b.query('ROLLBACK');
  };

  try{

    for(const db of [a,b]){

      const identity=(await db.query(`
        SELECT current_database() AS db,
               host(inet_server_addr()) AS host
      `)).rows[0];

      assert.equal(
        identity.db,
        'turentu_wallet_concurrency_test'
      );

      assert.equal(identity.host,'127.0.0.1');
    }

    const fixture=(await a.query(`
      SELECT id,ambiente_operativo,eliminato_il
      FROM utente
      WHERE id=$1
    `,[userId])).rows[0];

    assert.ok(fixture);
    assert.equal(fixture.ambiente_operativo,'test');
    assert.equal(fixture.eliminato_il,null);

    await t.test(
      'Account attivo acquisisce lock',
      async()=>{

        await begin(a);

        try{

          const result=
            await lockActiveAccountTx(a,userId);

          assert.equal(Number(result.id),userId);

        }finally{
          await rollback();
        }
      }
    );

    await t.test(
      'Prenotazione blocca cancellazione concorrente',
      async()=>{

        await begin(a);
        await begin(b);

        try{

          await lockActiveAccountTx(a,userId);

          await assert.rejects(
            removeAccountTx(b,userId),
            error=>error.code==='55P03'
          );

        }finally{
          await rollback();
        }
      }
    );

    await t.test(
      'Cancellazione blocca nuova prenotazione',
      async()=>{

        await begin(a);
        await begin(b);

        try{

          const result=
            await removeAccountTx(a,userId);

          assert.equal(result.success,true);

          await assert.rejects(
            lockActiveAccountTx(b,userId),
            error=>error.code==='55P03'
          );

        }finally{
          await rollback();
        }
      }
    );

    await t.test(
      'Wallet blocca cancellazione concorrente',
      async()=>{

        await begin(a);
        await begin(b);

        try{

          await lockWalletUser(a,userId);

          await assert.rejects(
            removeAccountTx(b,userId),
            error=>error.code==='55P03'
          );

        }finally{
          await rollback();
        }
      }
    );

    await t.test(
      'Account anonimizzato rifiuta prenotazione',
      async()=>{

        await begin(a);

        try{

          const result=
            await removeAccountTx(a,userId);

          assert.equal(result.success,true);

          await assert.rejects(
            lockActiveAccountTx(a,userId),
            error=>error.code==='ACCOUNT_UNAVAILABLE'
          );

        }finally{
          await rollback();
        }
      }
    );

    await t.test(
      'Account anonimizzato rifiuta Wallet',
      async()=>{

        await begin(a);

        try{

          const result=
            await removeAccountTx(a,userId);

          assert.equal(result.success,true);

          await assert.rejects(
            lockWalletUser(a,userId),
            /WALLET_USER_UNAVAILABLE/
          );

        }finally{
          await rollback();
        }
      }
    );

    await t.test(
      'Rollback ripristina accesso account',
      async()=>{

        await begin(a);

        try{

          const result=
            await lockActiveAccountTx(a,userId);

          assert.equal(result.eliminato_il,null);

        }finally{
          await rollback();
        }
      }
    );

    await t.test(
      'Account originale conservato',
      async()=>{

        const result=await a.query(`
          SELECT id,eliminato_il
          FROM utente
          WHERE id=$1
        `,[userId]);

        assert.equal(result.rowCount,1);
        assert.equal(result.rows[0].eliminato_il,null);
      }
    );

  }finally{

    await rollback();

    a.release();
    b.release();

    await pool.end();

    console.log(
      'ROLLBACK COMPLETO - NESSUNA CANCELLAZIONE REALE'
    );
  }
});
