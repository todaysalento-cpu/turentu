import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(
  new URL(
    '../services/google-api/api-guard-monitor.service.js',
    import.meta.url
  ),
  'utf8'
).replace(/^import\s+[\s\S]*?;\r?\n/gm, '');

const { buildBudgetAlerts, checkApiBudgets } =
  await import(
    'data:text/javascript;base64,' +
    Buffer.from(source).toString('base64')
  );

function report(used, monthly = 0) {
  return {
    mode: 'enforce',
    period: {
      day: '2027-01-02',
      month: '2027-01'
    },
    day: { reserved_credits: used },
    month: { reserved_credits: monthly },
    budgetDailyCredits: 4500,
    budgetMonthlyCredits: 75000
  };
}

test('Geoapify: nessun avviso sotto 80%', () => {
  assert.equal(
    buildBudgetAlerts('geoapify', report(3599)).length,
    0
  );
});

test('Geoapify: soglia 80%', () => {
  assert.equal(
    buildBudgetAlerts('geoapify', report(3600)).length,
    1
  );
});

test('Geoapify: soglia 90%', () => {
  assert.equal(
    buildBudgetAlerts('geoapify', report(4050)).length,
    2
  );
});

test('Geoapify: soglia 100%', () => {
  assert.equal(
    buildBudgetAlerts('geoapify', report(4500)).length,
    3
  );
});

test('Geoapify: budget mensile', () => {
  assert.equal(
    buildBudgetAlerts('geoapify', report(0, 67500)).length,
    2
  );
});

test('Provider disabilitato: nessun avviso', () => {
  const r = report(4500);
  r.mode = 'disabled';

  assert.equal(
    buildBudgetAlerts('geoapify', r).length,
    0
  );
});

test('Google: conversione budget in micro euro', () => {
  const r = {
    mode: 'enforce',
    period: {
      day: '2027-01-02',
      month: '2027-01'
    },
    day: { reserved_micro_eur: 900000 },
    month: {},
    budgetDailyEur: 1,
    budgetMonthlyEur: 30
  };

  assert.equal(buildBudgetAlerts('google', r).length, 2);
});

test('Outbox: chiavi stabili e inserimento idempotente', async () => {
  const events = new Map();

  const db = {
    query: async (sql, args) => {
      assert.ok(sql.includes('ON CONFLICT(event_key) DO NOTHING'));

      if (!events.has(args[0])) {
        events.set(args[0], args);
      }
    }
  };

  const reports = {
    geoapify: async () => report(4500)
  };

  await checkApiBudgets(db, reports);
  await checkApiBudgets(db, reports);

  assert.equal(events.size, 3);
});

test('Budget non valido: nessun falso allarme', () => {
  const r = report(4500);
  r.budgetDailyCredits = 0;

  assert.equal(
    buildBudgetAlerts('geoapify', r).length,
    0
  );
});
const { buildOperationalAlerts } = await import(
  'data:text/javascript;base64,' +
  Buffer.from(source).toString('base64')
);

test('Provider: nessun avviso sotto 5 errori', () => {
  const r = report(0);
  r.day.http_error = 4;
  assert.equal(buildOperationalAlerts('geoapify', r).length, 0);
});

test('Provider: soglia 5 errori', () => {
  const r = report(0);
  r.day.http_error = 3;
  r.day.transport_error = 2;
  assert.equal(buildOperationalAlerts('geoapify', r).length, 1);
});

test('Provider: soglia 20 errori', () => {
  const r = report(0);
  r.day.http_error = 20;
  assert.equal(buildOperationalAlerts('geoapify', r).length, 2);
});

test('Provider: soglia 50 errori', () => {
  const r = report(0);
  r.day.transport_error = 50;
  assert.equal(buildOperationalAlerts('geoapify', r).length, 3);
});

test('Google: limite singola API al 90%', () => {
  const r = report(0);
  r.dailyUnitCaps = { directions: 100 };
  r.day['api:directions:reserved_units'] = 90;
  assert.equal(buildOperationalAlerts('google', r).length, 2);
});

test('Google disabilitato: nessun falso allarme', () => {
  const r = report(0);
  r.mode = 'disabled';
  r.day.http_error = 50;
  assert.equal(buildOperationalAlerts('google', r).length, 0);
});

test('Outbox: deduplica anche gli errori provider', async () => {
  const events = new Map();
  const r = report(4500);
  r.day.http_error = 50;

  const db = {
    query: async (sql, args) => {
      events.set(args[0], args);
    }
  };

  const reports = { geoapify: async () => r };

  await checkApiBudgets(db, reports);
  await checkApiBudgets(db, reports);

  assert.equal(events.size, 6);
});
const { checkBudgetRecovery } = await import(
  'data:text/javascript;base64,' +
  Buffer.from(source).toString('base64')
);

test('Ripristino budget persistente e deduplicato', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { PGlite } = require(
    process.env.PGLITE_PATH || '@electric-sql/pglite'
  );

  const db = new PGlite();

  try {
    await db.exec(`
      CREATE TABLE admin_operational_events (
        event_key text UNIQUE NOT NULL,
        kind text NOT NULL,
        entity_id text NOT NULL,
        message text NOT NULL
      );

      CREATE TABLE api_guard_monitor_state (
        provider text PRIMARY KEY,
        state jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    const adapter = {
      connect: async () => ({
        query: (...args) => db.query(...args),
        release() {}
      })
    };

    await checkBudgetRecovery(
      adapter, 'geoapify', report(4500)
    );

    await checkBudgetRecovery(
      adapter, 'geoapify', report(2000)
    );

    await checkBudgetRecovery(
      adapter, 'geoapify', report(2000)
    );

    const result = await db.query(
      'SELECT * FROM admin_operational_events'
    );

    assert.equal(result.rows.length, 1);
    assert.ok(
      result.rows[0].message.includes('RIPRISTINO BUDGET')
    );

  } finally {
    await db.close();
  }
});
const { runApiMonitorExclusive } = await import(
  'data:text/javascript;base64,' +
  Buffer.from(source).toString('base64')
);

test('Lock: seconda istanza esclusa', async () => {
  let locked = false;
  let executions = 0;

  const db = {
    connect: async () => ({
      query: async sql => {
        if (sql.includes('pg_try_advisory_lock')) {
          if (locked) {
            return { rows: [{ acquired: false }] };
          }
          locked = true;
          return { rows: [{ acquired: true }] };
        }

        if (sql.includes('pg_advisory_unlock')) {
          locked = false;
        }

        return { rows: [] };
      },
      release() {}
    })
  };

  let finish;
  const gate = new Promise(resolve => {
    finish = resolve;
  });

  const run = async () => {
    executions++;
    await gate;
  };

  const first = runApiMonitorExclusive(db, run);
  await new Promise(resolve => setImmediate(resolve));

  try {
    assert.equal(
      await runApiMonitorExclusive(db, run),
      false
    );
  } finally {
    finish();
    await first;
  }

  assert.equal(executions, 1);
  assert.equal(locked, false);
});

test('Lock: rilascio anche in caso di errore', async () => {
  let unlocked = false;
  let released = false;

  const db = {
    connect: async () => ({
      query: async sql => {
        if (sql.includes('pg_try_advisory_lock')) {
          return { rows: [{ acquired: true }] };
        }

        unlocked = true;
        return { rows: [] };
      },
      release() {
        released = true;
      }
    })
  };

  await assert.rejects(
    runApiMonitorExclusive(db, async () => {
      throw new Error('TEST_FAILURE');
    }),
    /TEST_FAILURE/
  );

  assert.equal(unlocked, true);
  assert.equal(released, true);
});