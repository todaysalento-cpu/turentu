const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { PGlite } = require(
  process.env.PGLITE_PATH || '@electric-sql/pglite'
);

test('Firebase Unification V1', async () => {
  const source = fs.readFileSync(
    path.join(
      __dirname,
      '../services/notifications/push-token.service.js'
    ),
    'utf8'
  ).replace(/^import .*;\r?\n/gm, '');

  const {
    isFcmCandidate,
    registerPushToken,
    getFcmTokens,
    invalidateFcmToken
  } = await import(
    'data:text/javascript;base64,' +
    Buffer.from(source).toString('base64')
  );

  const db = new PGlite();

  const adapter = {
    query: async (...args) => {
      const result = await db.query(...args);

      return {
        ...result,
        rowCount: result.rows.length
      };
    },

    connect: async () => ({
      ...adapter,
      release() {}
    })
  };

  const tokenA = 'A'.repeat(150);
  const tokenB = 'B'.repeat(150);
  const tokenC = 'C'.repeat(150);

  try {
    await db.exec(`
      CREATE TABLE utente (
        id int PRIMARY KEY,
        eliminato_il timestamptz
      );

      CREATE TABLE utente_push_tokens (
        id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        user_id int,
        push_token text,
        device_type text,
        created_at timestamptz DEFAULT now(),
        UNIQUE(user_id, push_token)
      );

      CREATE TABLE notification_invalid_tokens (
        token_hash text PRIMARY KEY,
        invalidated_at timestamptz DEFAULT now()
      );

      INSERT INTO utente VALUES
        (1, NULL),
        (2, NULL),
        (3, now());
    `);

    // Validazione formato
    assert.equal(isFcmCandidate(tokenA), true);
    assert.equal(isFcmCandidate('token-a'), false);
    assert.equal(
      isFcmCandidate('ExponentPushToken[abc123]'),
      false
    );

    // Registrazione token Expo ignorata
    const ignored = await registerPushToken(
      1, 'ExponentPushToken[abc123]',
      'android', adapter
    );

    assert.equal(ignored.ignored, true);

    // Registrazione FCM
    const registered = await registerPushToken(
      1, tokenA, 'android', adapter
    );

    assert.equal(registered.success, true);

    // Registrazione ripetuta senza duplicazione
    await registerPushToken(
      1, tokenA, 'android', adapter
    );

    assert.deepEqual(
      await getFcmTokens(1, adapter),
      [tokenA]
    );

    // Secondo dispositivo
    await registerPushToken(
      1, tokenB, 'ios', adapter
    );

    assert.deepEqual(
      await getFcmTokens(1, adapter),
      [tokenB, tokenA]
    );

    // Protezione associazione ad altro account
    const conflict = await registerPushToken(
      2, tokenA, 'android', adapter
    );

    assert.equal(conflict.conflict, true);

    // Errore temporaneo: token conservato
    assert.equal(
      await invalidateFcmToken(
        tokenA, 'messaging/server-unavailable',
        adapter
      ),
      false
    );

    // Errore permanente: token escluso
    assert.equal(
      await invalidateFcmToken(
        tokenA,
        'messaging/registration-token-not-registered',
        adapter
      ),
      true
    );

    assert.deepEqual(
      await getFcmTokens(1, adapter),
      [tokenB]
    );

    // Account eliminato
    await registerPushToken(
      3, tokenC, 'android', adapter
    );

    assert.deepEqual(
      await getFcmTokens(3, adapter),
      []
    );

    // Nessuna cancellazione fisica
    const { rows } = await db.query(`
      SELECT count(*)::int AS n
      FROM utente_push_tokens
    `);

    assert.equal(rows[0].n, 3);

    console.log('Firebase Unification: tutti i controlli OK');

  } finally {
    await db.close();
  }
});