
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
  max: 10,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000
});

function expected(profile) {
  return {
    expectedConfigHash: profile.config_hash,
    expectedRevision: profile.revision
  };
}

function verificationOptions() {
  return {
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
  };
}

async function readProfile(id) {
  const { rows: [row] } = await pool.query(
    'SELECT * FROM public.event_api_profiles WHERE id=$1',
    [id]
  );

  return row;
}

test('PostgreSQL: concorrenza reale profili API', async () => {
  let sourceId = null;

  try {
    const { rows: [identity] } = await pool.query(`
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

    const domain = `test-${randomUUID()}.example.com`;

    const { rows: [source] } = await pool.query(`
      INSERT INTO public.event_image_sources
        (nome, dominio, estrazione_eventi_abilitata)
      VALUES ($1, $2, TRUE)
      RETURNING id
    `, ['Fonte test concorrenza API', domain]);

    sourceId = source.id;

    const candidate = {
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
    };

    // 1. Dieci inserimenti concorrenti.

    const inserted = await Promise.all(
      Array.from({ length: 10 }, () =>
        saveApiProfile(pool, sourceId, candidate)
      )
    );

    const ids = new Set(
      inserted.map(row => row.id)
    );

    assert.equal(ids.size, 1);

    const first = inserted[0];

    const { rows: [count] } = await pool.query(`
      SELECT COUNT(*)::integer AS total
      FROM public.event_api_profiles
      WHERE source_id=$1
    `, [sourceId]);

    assert.equal(count.total, 1);

    // 2. Due verifiche realmente sovrapposte.

    let arrivals = 0;
    let release;
    let rejectBarrier;

    const barrier = new Promise((resolve, reject) => {
      release = resolve;
      rejectBarrier = reject;
    });

    const timer = setTimeout(
      () => rejectBarrier(new Error('BARRIER_TIMEOUT')),
      5000
    );

    async function synchronizedFetch() {
      arrivals++;

      if (arrivals === 2) {
        release();
      }

      await barrier;

      return verificationOptions().fetchJson();
    }

    let verificationResults;

    try {
      verificationResults = await Promise.allSettled([
        verifyAndSaveApiProfile(
          pool,
          first.id,
          {
            paginationConfig: { mode: 'single' },
            fetchJson: synchronizedFetch
          }
        ),

        verifyAndSaveApiProfile(
          pool,
          first.id,
          {
            paginationConfig: { mode: 'single' },
            fetchJson: synchronizedFetch
          }
        )
      ]);
    } finally {
      clearTimeout(timer);
    }

    const verified = verificationResults.filter(
      result =>
        result.status === 'fulfilled' &&
        result.value.verified === true
    );

    const rejected = verificationResults.filter(
      result => result.status === 'rejected'
    );

    assert.equal(arrivals, 2);
    assert.equal(verified.length, 1);
    assert.equal(rejected.length, 1);

    assert.equal(
      rejected[0].reason.message,
      'API_PROFILE_VERIFICATION_STALE'
    );

    const profile = await readProfile(first.id);

    assert.equal(profile.status, 'candidate');
    assert.equal(String(profile.revision), '2');
    assert.equal(
      profile.verified_config_hash,
      profile.config_hash
    );

    // 3. Due approvazioni concorrenti.

    const approvals = await Promise.all([
      approveApiProfile(
        pool,
        first.id,
        expected(profile)
      ),

      approveApiProfile(
        pool,
        first.id,
        expected(profile)
      )
    ]);

    assert.equal(
      approvals.filter(Boolean).length,
      1
    );

    const approved = await readProfile(first.id);

    assert.equal(approved.status, 'approved');
    assert.equal(String(approved.revision), '3');

    // 4. Dieci successi concorrenti.

    const successes = await Promise.all(
      Array.from({ length: 10 }, () =>
        recordApiProfileResult(
          pool,
          approved.id,
          'success',
          expected(approved)
        )
      )
    );

    assert.equal(
      successes.filter(Boolean).length,
      10
    );

    const successful = await readProfile(first.id);

    assert.equal(successful.success_count, 10);
    assert.equal(successful.failure_count, 0);
    assert.equal(successful.consecutive_failures, 0);

    // 5. Dieci fallimenti concorrenti.

    const failures = await Promise.all(
      Array.from({ length: 10 }, () =>
        recordApiProfileResult(
          pool,
          approved.id,
          'failure',
          {
            ...expected(approved),
            threshold: 3
          }
        )
      )
    );

    assert.equal(
      failures.filter(Boolean).length,
      3
    );

    const suspended = await readProfile(first.id);

    assert.equal(suspended.status, 'suspended');
    assert.equal(suspended.failure_count, 3);
    assert.equal(suspended.consecutive_failures, 3);
    assert.equal(suspended.success_count, 10);
    assert.equal(String(suspended.revision), '4');

    // 6. Risultati obsoleti rifiutati.

    const stale = await Promise.all(
      Array.from({ length: 5 }, () =>
        recordApiProfileResult(
          pool,
          approved.id,
          'success',
          expected(approved)
        )
      )
    );

    assert.equal(
      stale.filter(Boolean).length,
      0
    );

    // 7. Due riattivazioni concorrenti.

    const reactivations = await Promise.all([
      approveApiProfile(
        pool,
        suspended.id,
        expected(suspended)
      ),

      approveApiProfile(
        pool,
        suspended.id,
        expected(suspended)
      )
    ]);

    assert.equal(
      reactivations.filter(Boolean).length,
      1
    );

    const final = await readProfile(first.id);

    assert.equal(final.status, 'approved');
    assert.equal(String(final.revision), '5');
    assert.equal(final.consecutive_failures, 0);
    assert.equal(final.failure_count, 3);
    assert.equal(final.success_count, 10);

    // 8. Vecchi risultati rifiutati anche
    // dopo la riattivazione.

    const oldResult = await recordApiProfileResult(
      pool,
      final.id,
      'failure',
      expected(approved)
    );

    assert.equal(oldResult, null);

  } finally {
    try {
      if (sourceId !== null) {
        await pool.query(
          'DELETE FROM public.event_image_sources WHERE id=$1',
          [sourceId]
        );

        const { rows: [remaining] } = await pool.query(`
          SELECT COUNT(*)::integer AS total
          FROM public.event_api_profiles
          WHERE source_id=$1
        `, [sourceId]);

        assert.equal(remaining.total, 0);
      }
    } finally {
      await pool.end();
    }
  }
});
