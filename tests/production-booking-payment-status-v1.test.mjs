
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {
  inspectBookingPaymentStatus
} from '../services/payments/booking-payment-status.service.js';

test('Production Booking Payment Status V1', async t => {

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
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    );

    const fixtures = (await c.query(`
      SELECT
        b.cliente_id,
        b.idempotency_key,
        b.request_id,
        b.pending_id,
        b.importo_cents
      FROM booking_idempotency b
      JOIN utente u ON u.id=b.cliente_id
      JOIN pending p ON p.id=b.pending_id
      WHERE u.ambiente_operativo='test'
        AND b.stato='completata'
        AND p.stato='pending'
        AND p.expires_at>clock_timestamp()
      ORDER BY b.created_at DESC
      LIMIT 3
    `)).rows;

    assert.equal(
      fixtures.length,3,
      'Servono tre fixture valide non scadute'
    );

    const first = fixtures[0];

    const inspect = (row) =>
      inspectBookingPaymentStatus(c,{
        userId:row.cliente_id,
        key:row.idempotency_key
      });

    const snapshot = async () =>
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

    for(const row of fixtures) {

      await t.test(
        'Pagamento verificato cliente '+row.cliente_id,
        async () => {

          const result = await inspect(row);

          assert.equal(result.stato,'completata');
          assert.equal(result.definitivo,true);
          assert.equal(result.pagatoConWallet,true);
          assert.equal(result.requestId,row.request_id);
          assert.equal(result.pendingId,row.pending_id);
          assert.equal(
            result.importoCents,
            Number(row.importo_cents)
          );
        }
      );
    }

    await t.test('Chiave inesistente',async()=>{

      const result = await inspectBookingPaymentStatus(
        c,{
          userId:first.cliente_id,
          key:randomUUID()
        }
      );

      assert.equal(result.stato,'non_trovata');
      assert.equal(result.definitivo,false);
      assert.equal(
        result.nuovoPagamentoConsentito,false
      );
      assert.equal(result.requestId,undefined);
    });

    await t.test('Isolamento tra clienti',async()=>{

      const other = fixtures.find(
        row=>row.cliente_id!==first.cliente_id
      );

      assert.ok(other);

      const result = await inspectBookingPaymentStatus(
        c,{
          userId:other.cliente_id,
          key:first.idempotency_key
        }
      );

      assert.equal(result.stato,'non_trovata');
      assert.equal(result.requestId,undefined);
      assert.equal(result.importoCents,undefined);
      assert.equal(result.pendingId,undefined);
    });

    await t.test('Chiave non valida',async()=>{

      await assert.rejects(
        ()=>inspectBookingPaymentStatus(c,{
          userId:first.cliente_id,
          key:'invalid-key'
        }),
        {
          code:'BOOKING_IDEMPOTENCY_KEY_INVALID'
        }
      );
    });

    await t.test('20 consultazioni identiche',async()=>{

      const expected = await inspect(first);

      for(let i=0;i<20;i++) {
        assert.deepEqual(
          await inspect(first),
          expected
        );
      }
    });

    await t.test('Nessuna variazione finanziaria',async()=>{

      assert.deepEqual(
        await snapshot(),
        before
      );
    });

    await t.test('Transazione in sola lettura',async()=>{

      const result = await c.query(
        'SHOW transaction_read_only'
      );

      assert.equal(
        result.rows[0].transaction_read_only,
        'on'
      );
    });

  } finally {

    await c.query('ROLLBACK').catch(()=>{});
    await c.end();

  }
});