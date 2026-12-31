const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

test('Firebase Device Security V1.1', async () => {
  const pg = new PGlite();

  try {
    await pg.exec(`
      CREATE TABLE utente (
        id INTEGER PRIMARY KEY,
        eliminato_il TIMESTAMP
      );

      CREATE TABLE utente_push_tokens (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        push_token TEXT NOT NULL,
        device_type TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, push_token)
      );

      CREATE TABLE notification_invalid_tokens (
        token_hash TEXT PRIMARY KEY,
        invalidated_at TIMESTAMPTZ DEFAULT NOW()
      );

      INSERT INTO utente(id) VALUES (1), (2);
    `);

    const query = async (sql, params = []) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        return { rows: [], rowCount: 0 };
      }

      const result = await pg.query(sql, params);

      return {
        ...result,
        rowCount:
          result.affectedRows || result.rows.length
      };
    };

    const db = {
      query,
      connect: async () => ({
        query,
        release() {}
      })
    };

    const source = fs.readFileSync(
      'services/notifications/push-token.service.js',
      'utf8'
    ).replace(
      /^import .*?;\r?$/gm,
      'const pool = null;'
    );

    const {
      registerPushToken,
      unregisterPushToken,
      getFcmTokens
    } = await import(
      'data:text/javascript;base64,' +
      Buffer.from(source).toString('base64')
    );

    const tokenA = 'A'.repeat(150);
    const tokenB = 'B'.repeat(150);
    const tokenC = 'C'.repeat(150);
    const tokenD = 'D'.repeat(150);

    await registerPushToken(1, tokenA, 'android', db);
    await registerPushToken(1, tokenB, 'ios', db);
    await registerPushToken(2, tokenC, 'android', db);

    assert.equal(
      (await getFcmTokens(1, db)).length, 2
    );

    // Un altro account non puo invalidare il token.
    await unregisterPushToken(2, tokenA, db);

    assert.equal(
      (await getFcmTokens(1, db)).length, 2
    );

    // Logout del dispositivo A.
    await unregisterPushToken(1, tokenA, db);

    assert.deepEqual(
      await getFcmTokens(1, db), [tokenB]
    );

    // Gli altri account restano operativi.
    assert.deepEqual(
      await getFcmTokens(2, db), [tokenC]
    );

    // Logout ripetuto: idempotenza.
    await unregisterPushToken(1, tokenA, db);

    // Il vecchio token non torna operativo.
    const rejected = await registerPushToken(1, tokenA, 'android', db);
    assert.equal(rejected.success, false);
    assert.equal(rejected.rotationRequired, true);
    assert.equal(rejected.code, 'TOKEN_ROTATION_REQUIRED');

    assert.deepEqual(
      await getFcmTokens(1, db), [tokenB]
    );

    // Registrazione dopo rotazione Firebase.
    await registerPushToken(1, tokenD, 'android', db);

    assert.deepEqual(
      new Set(await getFcmTokens(1, db)),
      new Set([tokenB, tokenD])
    );

    // Token Expo non valido.
    const invalid = await unregisterPushToken(
      1, 'ExponentPushToken[test]', db
    );

    assert.equal(invalid.invalid, true);

    // Nessuna cancellazione dello storico.
    const history = await query(
      'SELECT COUNT(*)::int AS total FROM utente_push_tokens'
    );

    assert.equal(history.rows[0].total, 4);

    console.log('Firebase Device Security: tutti i controlli OK');

  } finally {
    await pg.close();
  }
});