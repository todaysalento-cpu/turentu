
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

import {
  saveApiProfile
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

test('PostgreSQL: persistenza e deduplicazione profili API', async () => {
  let db;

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

    const domain = `test-${randomUUID()}.example.com`;

    const { rows: [source] } = await db.query(`
      INSERT INTO public.event_image_sources
        (nome, dominio, estrazione_eventi_abilitata)
      VALUES ($1, $2, TRUE)
      RETURNING id
    `, ['Fonte API di test', domain]);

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

    // 1. Inserimento reale.

    const first = await saveApiProfile(
      db,
      source.id,
      candidate
    );

    assert.ok(first.id);
    assert.equal(first.status, 'candidate');
    assert.equal(String(first.revision), '1');
    assert.equal(first.quality_score, 90);
    assert.equal(first.query_params.app_code, '78887');
    assert.equal(first.pagination_config.mode, 'unverified');
    assert.equal(first.approved_config_hash, null);
    assert.equal(first.verified_config_hash, null);

    // 2. Deduplicazione reale.

    const second = await saveApiProfile(
      db,
      source.id,
      candidate
    );

    assert.equal(second.id, first.id);
    assert.equal(second.profile_key, first.profile_key);
    assert.equal(second.config_hash, first.config_hash);

    // 3. Aggiornamento punteggio qualità.

    const improved = await saveApiProfile(
      db,
      source.id,
      { ...candidate, score: 0.95 }
    );

    assert.equal(improved.id, first.id);
    assert.equal(improved.quality_score, 95);
    assert.equal(improved.config_hash, first.config_hash);

    // 4. Protezione configurazione esistente.

    const changed = await saveApiProfile(
      db,
      source.id,
      {
        ...candidate,
        fieldMapping: {
          arrayPath: ['data'],
          fields: {
            externalId: ['id'],
            title: ['titolo'],
            start: ['inizio']
          }
        }
      }
    );

    assert.equal(changed.id, first.id);
    assert.equal(changed.config_hash, first.config_hash);
    assert.deepEqual(changed.field_mapping, first.field_mapping);

    // 5. Separazione profili territoriali.

    const other = await saveApiProfile(
      db,
      source.id,
      {
        ...candidate,
        url: `https://${domain}/events?app_code=78886`
      }
    );

    assert.notEqual(other.id, first.id);
    assert.notEqual(other.profile_key, first.profile_key);

    // 6. Verifica numero effettivo di profili.

    const { rows: [count] } = await db.query(`
      SELECT COUNT(*)::integer AS total
      FROM public.event_api_profiles
      WHERE source_id = $1
    `, [source.id]);

    assert.equal(count.total, 2);

    // 7. Eliminazione a cascata.

    await db.query(`
      DELETE FROM public.event_image_sources
      WHERE id = $1
    `, [source.id]);

    const { rows: [remaining] } = await db.query(`
      SELECT COUNT(*)::integer AS total
      FROM public.event_api_profiles
      WHERE source_id = $1
    `, [source.id]);

    assert.equal(remaining.total, 0);

  } finally {
    try {
      if (db) {
        await db.query('ROLLBACK');
      }
    } finally {
      db?.release();
      await pool.end();
    }
  }
});
