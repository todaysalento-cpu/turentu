
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  saveApiProfile,
  verifyAndSaveApiProfile,
  approveApiProfile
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

test('PostgreSQL: verifica e approvazione profili API', async () => {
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
    `, ['Fonte verifica API', domain]);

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
      imageMapping: {
        paths: []
      }
    };

    const first = await saveApiProfile(
      db,
      source.id,
      candidate
    );

    assert.equal(first.status, 'candidate');

    // 1. Approvazione senza verifica: vietata.

    const premature = await approveApiProfile(
      db,
      first.id,
      {
        expectedConfigHash: first.config_hash,
        expectedRevision: first.revision
      }
    );

    assert.equal(premature, null);

    // 2. Estrazione incompleta: verifica negata.

    const incomplete = await verifyAndSaveApiProfile(
      db,
      first.id,
      {
        paginationConfig: { mode: 'single' },

        async fetchJson() {
          return {
            status: 200,
            body: {
              data: [
                {
                  id: 1,
                  nome: 'Evento di prova',
                  inizio: '20-12-2026 20:00'
                }
              ],
              meta: { total: 10 }
            }
          };
        }
      }
    );

    assert.equal(incomplete.verified, false);

    const { rows: [unchanged] } = await db.query(
      'SELECT * FROM public.event_api_profiles WHERE id=$1',
      [first.id]
    );

    assert.equal(unchanged.config_hash, first.config_hash);
    assert.equal(unchanged.revision, first.revision);
    assert.equal(unchanged.verified_config_hash, null);

    // 3. Verifica tecnica completa.

    const verified = await verifyAndSaveApiProfile(
      db,
      first.id,
      {
        paginationConfig: { mode: 'single' },

        async fetchJson() {
          return {
            status: 200,
            body: {
              data: [
                {
                  id: 1,
                  nome: 'Evento di prova',
                  inizio: '20-12-2026 20:00'
                }
              ],
              meta: { total: 1 }
            }
          };
        }
      }
    );

    assert.equal(verified.verified, true);
    assert.equal(verified.requiresApproval, true);

    const profile = verified.profile;

    assert.equal(profile.status, 'candidate');
    assert.equal(String(profile.revision), '2');
    assert.equal(profile.profile_key, first.profile_key);
    assert.notEqual(profile.config_hash, first.config_hash);
    assert.equal(profile.verified_config_hash, profile.config_hash);
    assert.ok(profile.verified_at);
    assert.equal(profile.approved_config_hash, null);
    assert.equal(profile.pagination_config.mode, 'single');

    // 4. Approvazione con hash obsoleto.

    const staleHash = await approveApiProfile(
      db,
      first.id,
      {
        expectedConfigHash: first.config_hash,
        expectedRevision: profile.revision
      }
    );

    assert.equal(staleHash, null);

    // 5. Approvazione con revisione obsoleta.

    const staleRevision = await approveApiProfile(
      db,
      first.id,
      {
        expectedConfigHash: profile.config_hash,
        expectedRevision: first.revision
      }
    );

    assert.equal(staleRevision, null);

    // 6. Fonte disabilitata: approvazione vietata.

    await db.query(
      'UPDATE public.event_image_sources SET estrazione_eventi_abilitata=FALSE WHERE id=$1',
      [source.id]
    );

    const disabled = await approveApiProfile(
      db,
      first.id,
      {
        expectedConfigHash: profile.config_hash,
        expectedRevision: profile.revision
      }
    );

    assert.equal(disabled, null);

    await db.query(
      'UPDATE public.event_image_sources SET estrazione_eventi_abilitata=TRUE WHERE id=$1',
      [source.id]
    );

    // 7. Approvazione valida.

    const approved = await approveApiProfile(
      db,
      first.id,
      {
        expectedConfigHash: profile.config_hash,
        expectedRevision: profile.revision
      }
    );

    assert.ok(approved);
    assert.equal(approved.status, 'approved');
    assert.equal(String(approved.revision), '3');
    assert.equal(approved.approved_config_hash, approved.config_hash);
    assert.equal(approved.verified_config_hash, approved.config_hash);
    assert.ok(approved.approved_at);

    // 8. Approvazione ripetuta: vietata.

    const repeated = await approveApiProfile(
      db,
      first.id,
      {
        expectedConfigHash: approved.config_hash,
        expectedRevision: approved.revision
      }
    );

    assert.equal(repeated, null);

    // 9. Nuova discovery: non altera il profilo approvato.

    const rediscovered = await saveApiProfile(
      db,
      source.id,
      candidate
    );

    assert.equal(rediscovered.id, approved.id);
    assert.equal(rediscovered.status, 'approved');
    assert.equal(rediscovered.config_hash, approved.config_hash);
    assert.equal(rediscovered.revision, approved.revision);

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
