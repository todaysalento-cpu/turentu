import { pool } from '../../db/db.js';
import {
  googleApiReport,
  geoapifyApiReport
} from './google-api-guard.service.js';

const THRESHOLDS = [80, 90, 100];

export function buildBudgetAlerts(provider, report) {
  if (report.mode !== 'enforce') return [];

  const geo = provider === 'geoapify';
  const label = geo ? 'Geoapify' : 'Google Maps';
  const metric = geo
    ? 'reserved_credits'
    : 'reserved_micro_eur';

  const alerts = [];

  for (const period of ['day', 'month']) {
    const daily = period === 'day';

    const limit = geo
      ? report[daily
          ? 'budgetDailyCredits'
          : 'budgetMonthlyCredits']
      : report[daily
          ? 'budgetDailyEur'
          : 'budgetMonthlyEur'] * 1000000;

    const used = report[period]?.[metric] ?? 0;
    const date = report.period?.[period];

    if (!Number.isFinite(limit) || limit <= 0 ||
        !Number.isFinite(used) || used < 0 || !date) {
      continue;
    }

    const percentage = used / limit * 100;

    const format = value => geo
      ? `${value} crediti`
      : `${(value / 1000000).toFixed(2)} EUR`;

    for (const threshold of THRESHOLDS) {
      if (percentage < threshold) continue;

      const key =
        `api_guard:${provider}:${period}:${date}:${threshold}`;

      const severity = threshold === 100
        ? 'CRITICO'
        : threshold === 90
          ? 'ALLERTA'
          : 'ATTENZIONE';

      alerts.push({
        key,
        entityId: provider,
        message:
          `${severity} - ${label}: budget ` +
          `${daily ? 'giornaliero' : 'mensile'} ` +
          `al ${percentage.toFixed(1)}%. ` +
          `Soglia ${threshold}%. ` +
          `Riservati ${format(used)} / ${format(limit)}. ` +
          `Residui ${format(Math.max(0, limit - used))}.`
      });
    }
  }

  return alerts;
}
export function buildOperationalAlerts(provider, report) {
  if (report.mode !== 'enforce') return [];

  const alerts = [];
  const day = report.period?.day;
  const counters = report.day || {};
  const label = provider === 'geoapify'
    ? 'Geoapify'
    : 'Google Maps';

  if (!day) return alerts;

  const errors =
    Number(counters.http_error || 0) +
    Number(counters.transport_error || 0);

  for (const threshold of [5, 20, 50]) {
    if (errors >= threshold) {
      alerts.push({
        key: `api_guard:${provider}:${day}:errors:${threshold}`,
        entityId: provider,
        message:
          `ALLERTA - ${label}: ${errors} errori HTTP ` +
          `o di trasporto registrati oggi. ` +
          `Soglia ${threshold}. Verificare il provider.`
      });
    }
  }

  if (provider === 'google') {
    for (const [api, limit] of Object.entries(
      report.dailyUnitCaps || {}
    )) {
      if (!Number.isFinite(limit) || limit <= 0) continue;

      const used = Number(
        counters[`api:${api}:reserved_units`] || 0
      );

      if (!Number.isFinite(used) || used < 0) continue;

      for (const threshold of THRESHOLDS) {
        if (used / limit * 100 < threshold) continue;

        alerts.push({
          key: `api_guard:google:${day}:${api}:${threshold}`,
          entityId: provider,
          message:
            `Google Maps - ${api}: soglia ${threshold}%. ` +
            `Unita riservate ${used}/${limit}.`
        });
      }
    }
  }

  return alerts;
}
export async function checkBudgetRecovery(db, provider, report) {
  if (report.mode !== 'enforce') return;

  const geo = provider === 'geoapify';
  const metric = geo
    ? 'reserved_credits'
    : 'reserved_micro_eur';

  const c = await db.connect();

  try {
    await c.query('BEGIN');

    await c.query(
      `INSERT INTO api_guard_monitor_state(provider)
       VALUES($1) ON CONFLICT DO NOTHING`,
      [provider]
    );

    const { rows } = await c.query(
      `SELECT state FROM api_guard_monitor_state
       WHERE provider=$1 FOR UPDATE`,
      [provider]
    );

    const previous = rows[0].state;
    const next = { ...previous };

    for (const period of ['day', 'month']) {
      const daily = period === 'day';

      const limit = geo
        ? report[daily
            ? 'budgetDailyCredits'
            : 'budgetMonthlyCredits']
        : report[daily
            ? 'budgetDailyEur'
            : 'budgetMonthlyEur'] * 1000000;

      const used = report[period]?.[metric] ?? 0;
      const date = report.period?.[period];

      if (!Number.isFinite(limit) || limit <= 0 ||
          !Number.isFinite(used) || used < 0 || !date) {
        continue;
      }

      const exhausted = used >= limit;
      const old = previous[period];

      if (old?.date && old.date > date) continue;

      let episode = old?.episode || 0;

      if (exhausted &&
          (!old?.exhausted || old.date !== date)) {
        episode++;
      }

      if (old?.exhausted && !exhausted) {
        await c.query(
          `INSERT INTO admin_operational_events
           (event_key,kind,entity_id,message)
           VALUES($1,'api_guard',$2,$3)
           ON CONFLICT(event_key) DO NOTHING`,
          [
            `api_guard:${provider}:${period}:recovery:${episode}`,
            provider,
            `RIPRISTINO BUDGET - ${provider}: ` +
            `disponibilita ${daily ? 'giornaliera' : 'mensile'} ` +
            `nuovamente presente. ` +
            `Utilizzo ${(used / limit * 100).toFixed(1)}%.`
          ]
        );
      }

      next[period] = { date, exhausted, episode };
    }

    await c.query(
      `UPDATE api_guard_monitor_state
       SET state=$2::jsonb, updated_at=now()
       WHERE provider=$1`,
      [provider, JSON.stringify(next)]
    );

    await c.query('COMMIT');

  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  } finally {
    c.release();
  }
}
export async function checkApiBudgets(
  db = pool,
  reports = {
    google: googleApiReport,
    geoapify: geoapifyApiReport
  }
) {
  for (const [provider, readReport] of Object.entries(reports)) {
    try {
      const report = await readReport();
      if (typeof db.connect === 'function') await checkBudgetRecovery(db, provider, report);
      const alerts = [...buildBudgetAlerts(provider, report), ...buildOperationalAlerts(provider, report)];

      for (const alert of alerts) {
        await db.query(
          `INSERT INTO admin_operational_events
           (event_key, kind, entity_id, message)
           VALUES ($1, 'api_guard', $2, $3)
           ON CONFLICT(event_key) DO NOTHING`,
          [alert.key, alert.entityId, alert.message]
        );
      }
    } catch (error) {
      console.error(
        '[API_MONITOR]',
        provider,
        error.code || error.name
      );
    }
  }
}
export async function runApiMonitorExclusive(db = pool, run = checkApiBudgets) {
  const c = await db.connect();
  let locked = false;
  let discard = false;

  try {
    const { rows } = await c.query(
      'SELECT pg_try_advisory_lock(731904, 145) AS acquired'
    );

    locked = rows[0].acquired;

    if (!locked) return false;

    await run(db);

    return true;
  } finally {
    try {
      if (locked) {
        await c.query(
          'SELECT pg_advisory_unlock(731904, 145)'
        );
      }
    } catch (error) {
      discard = true;
      throw error;
    } finally {
      c.release(discard);
    }
  }
}
let timer;
let running = false;

export function startApiGuardMonitor() {
  if (timer ||
      process.env.API_GUARD_NOTIFICATIONS_ENABLED !== 'true' ||
      process.env.ADMIN_OPERATIONAL_NOTIFICATIONS_ENABLED !== 'true' ||
      process.env.ADMIN_OPERATIONAL_NOTIFICATIONS_MODE !== 'live') {
    return;
  }

  const configured = Number(
    process.env.API_GUARD_NOTIFICATIONS_INTERVAL_MS || 60000
  );

  const interval = Number.isSafeInteger(configured)
    && configured >= 30000
    && configured <= 3600000
      ? configured
      : 60000;

  const tick = async () => {
    if (running) return;
    running = true;

    try {
      await runApiMonitorExclusive();
    } catch (error) {
      console.error('[API_MONITOR] TICK_FAILED', error.code || error.name);
    } finally {
      running = false;
    }
  };

  timer = setInterval(tick, interval);
  timer.unref();

  console.log('[API_MONITOR] Started', interval);
  void tick();
}