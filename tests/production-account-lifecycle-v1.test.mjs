
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

import {
  inspectAccountLifecycleTx,
  removeAccountTx
} from '../services/auth/account-lifecycle.service.js';

test('Production Account Lifecycle V1',async t=>{

  const url = new URL(process.env.DATABASE_URL);

  assert.equal(url.hostname,'127.0.0.1');

  url.pathname='/turentu_wallet_concurrency_test';

  const pool = new pg.Pool({
    connectionString:url.toString(),
    ssl:false,
    max:2
  });

  const db = await pool.connect();

  try{

    const identity = (await db.query(`
      SELECT current_database() AS db,
             host(inet_server_addr()) AS host
    `)).rows[0];

    assert.equal(
      identity.db,
      'turentu_wallet_concurrency_test'
    );

    assert.equal(identity.host,'127.0.0.1');

    await db.query(
      'BEGIN ISOLATION LEVEL READ COMMITTED'
    );

    await db.query(
      "SET LOCAL lock_timeout='3s'"
    );

    await db.query(
      "SET LOCAL statement_timeout='15s'"
    );

    const users = (await db.query(`
      SELECT id
      FROM public.utente
      WHERE ambiente_operativo='test'
        AND eliminato_il IS NULL
        AND lower(btrim(tipo))='cliente'
      ORDER BY id DESC
      LIMIT 200
    `)).rows;

    assert.ok(users.length>0);

    let eligible=null;
    let walletBlocked=null;
    let attemptsBlocked=null;
    let pendingBlocked=null;

    for(const user of users){

      const id=Number(user.id);

      const status =
        await inspectAccountLifecycleTx(db,id);

      if(status.eliminabile && !eligible){
        eligible={id,status};
      }

      if(
        !walletBlocked &&
        status.blockers.includes(
          'WALLET_BALANCE_NOT_ZERO'
        )
      ){
        walletBlocked={id,status};
      }

      if(
        !attemptsBlocked &&
        status.blockers.includes(
          'BOOKING_ATTEMPTS_OPEN'
        )
      ){
        attemptsBlocked={id,status};
      }

      if(
        !pendingBlocked &&
        status.blockers.includes(
          'PENDING_FINANCIAL_OPEN'
        )
      ){
        pendingBlocked={id,status};
      }

      if(
        eligible &&
        walletBlocked &&
        attemptsBlocked &&
        pendingBlocked
      ) break;
    }

    console.log('FIXTURE DISPONIBILI',{
      eligible:eligible?.id,
      walletBlocked:walletBlocked?.id,
      attemptsBlocked:attemptsBlocked?.id,
      pendingBlocked:pendingBlocked?.id
    });

    assert.ok(
      eligible,
      'Serve una fixture senza impegni'
    );

    assert.ok(
      walletBlocked,
      'Serve una fixture con saldo Wallet'
    );

    const snapshot = async ()=>
      (await db.query(`
        SELECT
          (SELECT count(*) FROM utente)
            AS users,
          (SELECT count(*) FROM prenotazioni)
            AS bookings,
          (SELECT count(*) FROM pending)
            AS pending,
          (SELECT count(*) FROM pagamenti)
            AS payments,
          (SELECT count(*) FROM ar_pagamenti)
            AS ar_payments,
          (SELECT count(*) FROM transazioni_wallet)
            AS wallet_movements,
          (SELECT coalesce(sum(importo),0)
             FROM transazioni_wallet)
            AS wallet_total,
          (SELECT count(*) FROM booking_idempotency)
            AS attempts
      `)).rows[0];

    const before = await snapshot();

    await t.test(
      'Account senza impegni eliminabile',
      async()=>{

        assert.equal(
          eligible.status.eliminabile,true
        );

        assert.equal(
          eligible.status.blockers.length,0
        );
      }
    );

    await t.test(
      'Saldo Wallet protegge account',
      async()=>{

        const result =
          await removeAccountTx(
            db,walletBlocked.id
          );

        assert.equal(result.success,false);

        assert.ok(
          result.blockers.includes(
            'WALLET_BALANCE_NOT_ZERO'
          )
        );

        const user = (await db.query(`
          SELECT eliminato_il
          FROM utente WHERE id=$1
        `,[walletBlocked.id])).rows[0];

        assert.equal(user.eliminato_il,null);
      }
    );

    await t.test(
      'Tentativo finanziario aperto protegge account',
      {skip:!attemptsBlocked},
      async()=>{

        const result =
          await removeAccountTx(
            db,attemptsBlocked.id
          );

        assert.equal(result.success,false);

        assert.ok(
          result.blockers.includes(
            'BOOKING_ATTEMPTS_OPEN'
          )
        );
      }
    );

    await t.test(
      'Pending finanziario protegge account',
      {skip:!pendingBlocked},
      async()=>{

        const result =
          await removeAccountTx(
            db,pendingBlocked.id
          );

        assert.equal(result.success,false);

        assert.ok(
          result.blockers.includes(
            'PENDING_FINANCIAL_OPEN'
          )
        );
      }
    );

    await t.test(
      'Anonimizzazione account senza impegni',
      async()=>{

        const result =
          await removeAccountTx(db,eligible.id);

        assert.equal(result.success,true);
        assert.equal(result.anonimizzato,true);
      }
    );

    await t.test(
      'Identificativo utente conservato',
      async()=>{

        const result = await db.query(`
          SELECT id,nome,email,password,
                 phone,eliminato_il
          FROM utente
          WHERE id=$1
        `,[eligible.id]);

        assert.equal(result.rowCount,1);

        const user=result.rows[0];

        assert.equal(
          Number(user.id),eligible.id
        );

        assert.equal(
          user.nome,'Utente eliminato'
        );

        assert.ok(
          user.email.endsWith('@account.invalid')
        );

        assert.equal(
          user.password,'ACCOUNT_ELIMINATO'
        );

        assert.equal(user.phone,null);
        assert.ok(user.eliminato_il);
      }
    );

    await t.test(
      'Account anonimizzato non riutilizzabile',
      async()=>{

        await assert.rejects(
          inspectAccountLifecycleTx(
            db,eligible.id
          ),
          /ACCOUNT_ALREADY_DELETED/
        );
      }
    );

    await t.test(
      'Storico finanziario conservato',
      async()=>{

        assert.deepEqual(
          await snapshot(),
          before
        );
      }
    );

    await t.test(
      'Vincoli differiti rispettati',
      async()=>{

        await db.query(
          'SET CONSTRAINTS ALL IMMEDIATE'
        );
      }
    );

  }finally{

    try{

      await db.query('ROLLBACK');

      console.log(
        'ROLLBACK COMPLETO - NESSUN ACCOUNT ELIMINATO'
      );

    }finally{

      db.release();
      await pool.end();
    }
  }
});
