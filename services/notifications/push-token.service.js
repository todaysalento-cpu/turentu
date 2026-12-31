import { pool } from '../../db/db.js';

// ==================================================
// VALIDAZIONE FORMATO TOKEN FCM
// ==================================================

export function isFcmCandidate(token) {
  return typeof token === 'string'
    && /^[A-Za-z0-9_:-]{40,}$/.test(token);
}

// ==================================================
// REGISTRAZIONE CENTRALIZZATA TOKEN
// ==================================================

export async function registerPushToken(
  userId, token, deviceType, db = pool
) {
  if (!isFcmCandidate(token)) {
    return { success: true, ignored: true };
  }

  const platform = String(deviceType || '')
    .trim()
    .toLowerCase();

  const device = platform.startsWith('android')
    ? 'android'
    : platform.startsWith('ios')
      ? 'ios'
      : 'unknown';

  const client = await db.connect();

  try {
    await client.query('BEGIN');

    // Protezione registrazioni concorrenti
    await client.query(
      `SELECT pg_advisory_xact_lock(
        hashtextextended($1, 0)
      )`,
      [token]
    );


    // Verifica token precedentemente invalidato
    const invalidated = await client.query(
      `SELECT 1
        FROM notification_invalid_tokens
        WHERE token_hash =
          encode(
            sha256(convert_to($1, 'UTF8')),
            'hex'
          )
        LIMIT 1`,
      [token]
    );

    if (invalidated.rowCount) {
      await client.query('ROLLBACK');

      return {
        success: false,
        rotationRequired: true,
        code: 'TOKEN_ROTATION_REQUIRED'
      };
    }

    // Verifica associazione ad altri account
    const conflict = await client.query(
      `SELECT 1
       FROM utente_push_tokens
       WHERE push_token = $1
         AND user_id <> $2
       LIMIT 1`,
      [token, userId]
    );

    if (conflict.rowCount) {
      await client.query('ROLLBACK');

      return {
        success: false,
        conflict: true
      };
    }

    // Inserimento o aggiornamento senza cancellazioni
    await client.query(
      `INSERT INTO utente_push_tokens
        (user_id, push_token, device_type, created_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (user_id, push_token)
       DO UPDATE SET
         created_at = NOW(),
         device_type = CASE
           WHEN EXCLUDED.device_type = 'unknown'
           THEN utente_push_tokens.device_type
           ELSE EXCLUDED.device_type
         END`,
      [userId, token, device]
    );

    await client.query('COMMIT');

    return { success: true };

  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;

  } finally {
    client.release();
  }
}

// ==================================================
// RECUPERO TOKEN FCM IDONEI
// Ordinamento dal dispositivo più recente
// ==================================================

export async function getFcmTokens(userId, db = pool) {
  const { rows } = await db.query(`
    SELECT t.push_token

    FROM utente_push_tokens t

    JOIN utente u
      ON u.id = t.user_id

    WHERE t.user_id = $1

      AND u.eliminato_il IS NULL

      AND t.push_token ~ '^[A-Za-z0-9_:-]{40,}$'

      AND NOT EXISTS (
        SELECT 1
        FROM utente_push_tokens x
        WHERE x.push_token = t.push_token
          AND x.user_id <> t.user_id
      )

      AND NOT EXISTS (
        SELECT 1
        FROM notification_invalid_tokens i
        WHERE i.token_hash =
          encode(
            sha256(convert_to(t.push_token, 'UTF8')),
            'hex'
          )
      )

    ORDER BY
      t.created_at DESC NULLS LAST,
      t.id DESC

  `, [userId]);

  return rows.map(row => row.push_token);
}

// ==================================================
// INVALIDAZIONE TOKEN FIREBASE
// ==================================================

const invalidCodes = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token'
]);

export async function invalidateFcmToken(
  token, code, db = pool
) {
  if (!isFcmCandidate(token)) {
    return false;
  }

  if (!invalidCodes.has(code)) {
    return false;
  }

  await db.query(`
    INSERT INTO notification_invalid_tokens (
      token_hash
    )
    VALUES (
      encode(
        sha256(convert_to($1, 'UTF8')),
        'hex'
      )
    )
    ON CONFLICT (token_hash) DO NOTHING
  `, [token]);

  return true;
}

// ==================================================
// DISCONNESSIONE SICURA SINGOLO DISPOSITIVO
// ==================================================

export async function unregisterPushToken(
  userId, token, db = pool
) {
  if (!isFcmCandidate(token)) {
    return { success: false, invalid: true };
  }

  const client = await db.connect();

  try {
    await client.query('BEGIN');

    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [token]
    );

    await client.query(`
      INSERT INTO notification_invalid_tokens (token_hash)
      SELECT encode(
        sha256(convert_to(t.push_token, 'UTF8')),
        'hex'
      )
      FROM utente_push_tokens t
      WHERE t.user_id = $1
        AND t.push_token = $2
      ON CONFLICT (token_hash) DO NOTHING
    `, [userId, token]);

    await client.query('COMMIT');

    return { success: true };

  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;

  } finally {
    client.release();
  }
}
