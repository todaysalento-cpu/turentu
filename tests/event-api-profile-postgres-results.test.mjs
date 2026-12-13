
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  saveApiProfile,
  verifyAndSaveApiProfile,
  approveApiProfile,
  recordApiProfileResult
} from '../services/eventi/event-api-profile-store.service.js';

const password = process.env.EVENT_API_TEST_PASSWORD;

if (!password) {
  throw new Error('EVENT_API_TEST_PASSWORD_REQUIRED');
}

const pool = new pg.Pool({
  host: '127.0.0.1',
  port: 5432,
  database: 'turentu_api_test',
  user: 'turentu_api_tester',
  password,
  ssl: false,
  max: 2,
  connectionTimeoutMillis: 5000
});

function expected(profile) {
  return {
    expectedConfigHash: profile.config_hash,
    expectedRevision: profile.revision
  };
}

test('PostgreSQL: contatori, sospensione e riattivazione API', async () => {
  let db;
  let transaction = false;

  try {
    db = await pool.connect();

    const { rows: [identity] } = await db.query(`
      SELECT
        current_database() AS database,
        current_user AS username,
        inet_server_addr()::text AS address,
        inet_server_port() AS port
    `);

    assert.equal(identity.database, 'turentu_api_test');
    assert.equal(identity.username, 'turentu_api_tester');
    assert.equal(identity.address, '127.0.0.1/32');
    assert.equal(identity.port, 5432);

    await db.query('BEGIN');
    transaction = true;

    const domain = `test-${randomUUID()}.example.com`;

    const { rows: [source] } = await db.query(`
      INSERT INTO public.event_image_sources
        (nome, dominio, estrazione_eventi_abilitata)
      VALUES ($1, $2, TRUE)
      RETURNING id
    `, ['Fonte test contatori API', domain]);

    const candidate = await saveApiProfile(
      db,
      source.id,
      {
        url: `https://${domain}/events?app_code=78887`,
        path: ['data'],
        score: 0.9,
        fieldMapping: {
          arrayPath: ['data'],
          fields: {
            externalId: ['id'],
            title: ['nome'],
            start: ['inizio']
          }
        },
        imageMapping: { paths: [] }
      }
    );

    // 1. Un candidato non puo registrare risultati.

    const premature = await recordApiProfileResult(
      db,
      candidate.id,
      'success',
      expected(candidate)
    );

    assert.equal(premature, null);

    // 2. Verifica e approvazione.

    const verification = await verifyAndSaveApiProfile(
      db,
      candidate.id,
      {
        paginationConfig: { mode: 'single' },

        async fetchJson() {
          return {
            status: 200,
            body: {
              data: [{
                id: 1,
                nome: 'Evento di prova',
                inizio: '20-12-2026 20:00'
              }],
              meta: { total: 1 }
            }
          };
        }
      }
    );

    assert.equal(verification.verified, true);

    const approved = await approveApiProfile(
      db,
      candidate.id,
      expected(verification.profile)
    );

    assert.ok(approved);
    assert.equal(approved.status, 'approved');
    assert.equal(approved.success_count, 0);
    assert.equal(approved.failure_count, 0);
    assert.equal(approved.consecutive_failures, 0);

    const options = expected(approved);

    // 3. Registrazione successo.

    const success = await recordApiProfileResult(
      db,
      approved.id,
      'success',
      options
    );

    assert.equal(success.success_count, 1);
    assert.equal(success.failure_count, 0);
    assert.equal(success.consecutive_failures, 0);
    assert.ok(success.last_success_at);
    assert.ok(success.last_checked_at);
    assert.equal(success.revision, approved.revision);

    // 4. Primo fallimento.

    const failure = await recordApiProfileResult(
      db,
      approved.id,
      'failure',
      options
    );

    assert.equal(failure.failure_count, 1);
    assert.equal(failure.consecutive_failures, 1);
    assert.equal(failure.status, 'approved');

    // 5. HTTP 429 non penalizza la fonte.

    const limited = await recordApiProfileResult(
      db,
      approved.id,
      'rate_limited',
      options
    );

    assert.equal(limited.success_count, 1);
    assert.equal(limited.failure_count, 1);
    assert.equal(limited.consecutive_failures, 1);
    assert.equal(limited.status, 'approved');
    assert.equal(limited.revision, approved.revision);

    // 6. Successo azzera gli errori consecutivi.

    const recovered = await recordApiProfileResult(
      db,
      approved.id,
      'success',
      options
    );

    assert.equal(recovered.success_count, 2);
    assert.equal(recovered.failure_count, 1);
    assert.equal(recovered.consecutive_failures, 0);

    // 7. Tre fallimenti consecutivi.

    for (let i = 1; i <= 3; i++) {
      const row = await recordApiProfileResult(
        db,
        approved.id,
        'failure',
        {
          ...options,
          threshold: 3
        }
      );

      assert.ok(row);
      assert.equal(row.consecutive_failures, i);
      assert.equal(row.failure_count, i + 1);

      if (i < 3) {
        assert.equal(row.status, 'approved');
        assert.equal(row.revision, approved.revision);
      } else {
        assert.equal(row.status, 'suspended');
        assert.equal(
          BigInt(row.revision),
          BigInt(approved.revision) + 1n
        );
      }
    }

    const { rows: [suspended] } = await db.query(
      'SELECT * FROM public.event_api_profiles WHERE id=$1',
      [approved.id]
    );

    assert.equal(suspended.status, 'suspended');
    assert.equal(suspended.failure_count, 4);
    assert.equal(suspended.success_count, 2);
    assert.equal(suspended.consecutive_failures, 3);

    // 8. Un profilo sospeso non registra risultati.

    const blocked = await recordApiProfileResult(
      db,
      approved.id,
      'success',
      expected(suspended)
    );

    assert.equal(blocked, null);

    // 9. Riattivazione con revisione obsoleta negata.

    const stale = await approveApiProfile(
      db,
      approved.id,
      options
    );

    assert.equal(stale, null);

    // 10. Riattivazione manuale valida.

    const reactivated = await approveApiProfile(
      db,
      approved.id,
      expected(suspended)
    );

    assert.ok(reactivated);
    assert.equal(reactivated.status, 'approved');
    assert.equal(reactivated.consecutive_failures, 0);
    assert.equal(reactivated.failure_count, 4);
    assert.equal(reactivated.success_count, 2);

    assert.equal(
      BigInt(reactivated.revision),
      BigInt(suspended.revision) + 1n
    );

    // 11. Risultato proveniente da una vecchia revisione.

    const oldResult = await recordApiProfileResult(
      db,
      approved.id,
      'failure',
      options
    );

    assert.equal(oldResult, null);

    // 12. Hash errato.

    const wrongHash = await recordApiProfileResult(
      db,
      approved.id,
      'success',
      {
        expectedConfigHash: '0'.repeat(64),
        expectedRevision: reactivated.revision
      }
    );

    assert.equal(wrongHash, null);

    // 13. Fonte disabilitata.

    await db.query(
      'UPDATE public.event_image_sources SET estrazione_eventi_abilitata=FALSE WHERE id=$1',
      [source.id]
    );

    const disabled = await recordApiProfileResult(
      db,
      approved.id,
      'success',
      expected(reactivated)
    );

    assert.equal(disabled, null);

    await db.query(
      'UPDATE public.event_image_sources SET estrazione_eventi_abilitata=TRUE WHERE id=$1',
      [source.id]
    );

    // 14. Ripresa operativa.

    const final = await recordApiProfileResult(
      db,
      approved.id,
      'success',
      expected(reactivated)
    );

    assert.ok(final);
    assert.equal(final.status, 'approved');
    assert.equal(final.success_count, 3);
    assert.equal(final.failure_count, 4);
    assert.equal(final.consecutive_failures, 0);

  } finally {
    try {
      if (db && transaction) {
        await db.query('ROLLBACK');
      }
    } finally {
      db?.release();
      await pool.end();
    }
  }
});
