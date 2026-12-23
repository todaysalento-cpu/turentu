
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

import {
  cleanupExpiredWallet
} from '../services/payments/wallet-expiry.service.js';

test('Production Wallet Expiry V3',async t=>{

  const url = new URL(process.env.DATABASE_URL);

  assert.equal(url.hostname,'127.0.0.1');

  url.pathname='/turentu_wallet_concurrency_test';

  const pool = new pg.Pool({
    connectionString:url.toString(),
    ssl:false,
    max:4
  });

  try{

    const db = (await pool.query(`
      SELECT current_database() AS db,
             host(inet_server_addr()) AS host
    `)).rows[0];

    assert.equal(
      db.db,
      'turentu_wallet_concurrency_test'
    );

    assert.equal(db.host,'127.0.0.1');

    // Il test seleziona esclusivamente fixture
    // Wallet appartenenti a clienti test.

    const fixtures = (await pool.query(`
      SELECT
        p.id,
        p.cliente_id,
        p.request_id,
        p.prezzo,
        d.id AS debit_id
      FROM pending p
      JOIN utente u
        ON u.id=p.cliente_id
      JOIN transazioni_wallet d
        ON d.riferimento_id=p.request_id::text
       AND d.utente_id=p.cliente_id
       AND d.tipo='pagamento_corsa'
      WHERE u.ambiente_operativo='test'
        AND p.stato='pending'
        AND p.tipo_corsa='privata'
        AND p.ar_vincolata IS NOT TRUE
        AND p.ar_group_id IS NULL
        AND p.corsa_id IS NULL
        AND p.expires_at<=NOW()
        AND p.payment_intent_id=
            'wallet_'||p.request_id::text
        AND d.importo=-p.prezzo
        AND NOT EXISTS (
          SELECT 1
          FROM pagamenti pay
          WHERE pay.stripe_payment_intent=
                p.payment_intent_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM transazioni_wallet r
          WHERE r.tipo='RIMBORSO_CORSA'
            AND r.riferimento_id=p.request_id::text
        )
      ORDER BY p.expires_at,p.id
      LIMIT 100
    `)).rows;

    assert.ok(
      fixtures.length>0,
      'Nessuna fixture scaduta disponibile'
    );

    console.log(
      'FIXTURE SCADUTE:',
      fixtures.length
    );

    const ids = fixtures.map(f=>f.id);

    // Pool limitato alle fixture selezionate.
    // Nessuna richiesta estranea viene elaborata.

    const isolatedPool = {

      connect:()=>pool.connect(),

      query:(sql,params)=>{

        assert.ok(
          sql.includes('SELECT id') &&
          sql.includes('FROM public.pending') &&
          sql.includes('LIMIT 100'),
          'Query scheduler inattesa'
        );

        return pool.query(`
          SELECT id
          FROM public.pending
          WHERE id=ANY($1::int[])
            AND expires_at<=NOW()
            AND stato='pending'
            AND tipo_corsa='privata'
            AND ar_vincolata IS NOT TRUE
            AND ar_group_id IS NULL
            AND left(payment_intent_id,7)='wallet_'
          ORDER BY expires_at,id
          LIMIT 100
        `,[ids]);
      }
    };

    const inspect = async ()=>
      (await pool.query(`
        SELECT
          p.id,
          p.stato,
          p.prezzo,
          count(r.id)::int AS refunds,
          coalesce(sum(r.importo),0) AS refunded
        FROM pending p
        LEFT JOIN transazioni_wallet r
          ON r.riferimento_id=p.request_id::text
         AND r.utente_id=p.cliente_id
         AND r.tipo='RIMBORSO_CORSA'
        WHERE p.id=ANY($1::int[])
        GROUP BY p.id,p.stato,p.prezzo
        ORDER BY p.id
      `,[ids])).rows;

    const before = await inspect();

    await t.test(
      'Fixture senza rimborsi precedenti',
      async()=>{

        assert.equal(before.length,ids.length);

        for(const row of before){
          assert.equal(row.stato,'pending');
          assert.equal(row.refunds,0);
        }
      }
    );

    await t.test(
      'Esecuzione scheduler Wallet',
      async()=>{

        const result =
          await cleanupExpiredWallet(isolatedPool);

        assert.equal(
          result.scanned,
          fixtures.length
        );

        assert.equal(
          result.refunded,
          fixtures.length
        );
      }
    );

    await t.test(
      'Richieste scadute rifiutate',
      async()=>{

        const rows = await inspect();

        assert.equal(rows.length,ids.length);

        for(const row of rows){
          assert.equal(row.stato,'rifiutata');
        }
      }
    );

    await t.test(
      'Rimborso esatto per ogni richiesta',
      async()=>{

        const rows = await inspect();

        for(const row of rows){

          assert.equal(row.refunds,1);

          assert.equal(
            Number(row.refunded),
            Number(row.prezzo)
          );
        }
      }
    );

    await t.test(
      'Secondo ciclo senza doppi accrediti',
      async()=>{

        const previous = await inspect();

        const result =
          await cleanupExpiredWallet(isolatedPool);

        assert.equal(result.scanned,0);
        assert.equal(result.refunded,0);

        assert.deepEqual(
          await inspect(),
          previous
        );
      }
    );

    await t.test(
      'Dieci cicli ripetuti senza movimenti',
      async()=>{

        const previous = await inspect();

        for(let i=0;i<10;i++){

          const result =
            await cleanupExpiredWallet(isolatedPool);

          assert.equal(result.refunded,0);
        }

        assert.deepEqual(
          await inspect(),
          previous
        );
      }
    );

    await t.test(
      'Storico prenotazioni conservato',
      async()=>{

        assert.equal(
          (await inspect()).length,
          fixtures.length
        );
      }
    );

  }finally{

    await pool.end();
  }
});
