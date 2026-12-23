import fs from 'node:fs';
import assert from 'node:assert/strict';

const file =
  'services/payments/admin-reconciliation.service.js';

const original = fs.readFileSync(file, 'utf8');

assert.ok(
  !original.includes('ADMIN_RECONCILIATION_SAFETY_V1')
);

let s = original.split(String.fromCharCode(13,10)).join(String.fromCharCode(10));

function replace(from, to) {
  assert.equal(s.split(from).length, 2, from);
  s = s.replace(from, to);
}

replace(
  '  let tx = false;',
  `  // ADMIN_RECONCILIATION_SAFETY_V1
  let tx = false;
  let discardClient = false;
  let commitStarted = false;
  let committed = false;`
);

replace(
  "await client.query('BEGIN'); tx = true;",
  "await client.query('BEGIN ISOLATION LEVEL READ COMMITTED'); tx = true;"
);

replace(
  'SELECT id FROM public.corse WHERE id=$1 FOR UPDATE',
  'SELECT id, stato FROM public.corse WHERE id=$1 FOR UPDATE'
);

replace(
  "if (ride.rows.length !== 1) reject(404, 'Corsa non trovata');",
  `if (ride.rows.length !== 1) reject(404, 'Corsa non trovata');

    if (
      action === 'rilascia' &&
      ride.rows[0].stato !== 'completata'
    ) {
      reject(
        409,
        'Corsa non completata: utilizzare il flusso di chiusura corsa'
      );
    }`
);

replace(
  'pr.prezzo_totale\n',
  'pr.prezzo_totale, pr.ar_group_id\n'
);

replace(
  '    const payment = rows[0];',
  `    const payment = rows[0];

    if (payment.ar_group_id != null) {
      reject(
        409,
        'Pagamento A/R: utilizzare il relativo flusso finanziario'
      );
    }`
);

replace(
  "intent.status !== 'succeeded' || intent.amount_received !== expected",
  `intent.status !== 'succeeded' ||
        intent.capture_method !== 'manual' ||
        intent.amount_received !== expected`
);

replace(
  '    await client.query(`UPDATE public.pagamenti',
  '    const updated = await client.query(`UPDATE public.pagamenti'
);

replace(
  "    if (target === 'pagato') await contabilizzaPagamento(client, payment.id);",
  `    if (updated.rowCount !== 1) {
      reject(409, 'Aggiornamento pagamento non confermato');
    }

    if (target === 'pagato') {
      await contabilizzaPagamento(client, payment.id);
    }`
);

replace(
  "    await client.query('COMMIT'); tx = false;",
  `    commitStarted = true;

    const result = await client.query('COMMIT');

    if (result.command !== 'COMMIT') {
      discardClient = true;

      throw Object.assign(
        new Error('COMMIT non confermato'),
        { code: 'TURENTU_COMMIT_REJECTED', status: 503 }
      );
    }

    committed = true;
    tx = false;`
);

replace(
  `    if (tx) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();`,
  `    if (tx && !committed) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discardClient = true;
      }
    }

    if (commitStarted && !committed) {
      discardClient = true;

      throw Object.assign(
        new Error('Esito riconciliazione da verificare'),
        {
          code: 'TRANSACTION_COMMIT_REQUIRES_RECONCILIATION',
          status: 503,
          cause: error
        }
      );
    }

    if (['55P03', '40P01', '40001'].includes(error.code)) {
      throw Object.assign(
        new Error('Operazione finanziaria concorrente'),
        { status: 409, code: error.code }
      );
    }

    throw error;
  } finally {
    client.release(discardClient);`
);

fs.writeFileSync(
  file + '.bak-admin-safety-v1',
  original
);

fs.writeFileSync(file, s);

console.log('ADMIN RECONCILIATION SAFETY V1 APPLICATA');
console.log('BACKUP CREATO');
console.log('DATABASE NON MODIFICATO');
