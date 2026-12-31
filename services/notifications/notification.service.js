import { pool } from '../../db/db.js';
import { sendPush } from './push.service.js';
import { sendNotification } from '../../socket.js';
import {
  getFcmTokens,
  invalidateFcmToken
} from './push-token.service.js';

const getRomeISOString = () => {
  const d = new Date();
  return new Date(
    d.toLocaleString('en-US', {
      timeZone: 'Europe/Rome'
    })
  ).toISOString();
};

export async function deliverNotification(
  notification,
  { role, title = 'Nuova Notifica', data = {} }
) {
  const {
    id,
    user_id: userId,
    type,
    message
  } = notification;

  // Consegna tramite socket
  try {
    await sendNotification({
      userId, role, notification
    });
  } catch (error) {
    console.warn(
      'Consegna notifica socket:',
      error.message
    );
  }

  // Consegna tramite Firebase
  try {
    const tokens = await getFcmTokens(userId);

    for (const token of tokens) {
      try {
        const result = await sendPush(
          token,
          title,
          message,
          {
            ...data,
            notificationId: String(id),
            type
          }
        );

        if (!result?.success) {
          await invalidateFcmToken(
            token,
            result?.code
          );

          console.warn(
            '[FCM] Invio non riuscito:',
            result?.code || 'unknown'
          );
        }
      } catch (error) {
        console.error(
          '[FCM] Errore dispositivo:',
          error.code || error.name
        );
      }
    }
  } catch (error) {
    console.error(
      '[FCM] Errore consegna:',
      error.code || error.name
    );
  }
}

export async function notifyUser(
  userId,
  { type, title, message, role, data }
) {
  try {
    const { rows: [notification] } =
      await pool.query(`
        INSERT INTO notifications
          (user_id, type, message, seen, created_at)
        VALUES ($1, $2, $3, false, $4)
        RETURNING *
      `, [
        userId,
        type,
        message,
        getRomeISOString()
      ]);

    await deliverNotification(
      notification,
      { role, title, data }
    );

    return notification;

  } catch (error) {
    console.error(
      'Salvataggio o consegna notifica:',
      error.message
    );
    throw error;
  }
}