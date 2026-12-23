import fs from 'node:fs';
import assert from 'node:assert/strict';

const p = 'services/corsa/corse.service.js';
const source = fs.readFileSync(p, 'utf8');

const start = source.indexOf(
  'export async function toggleCorsa('
);

assert.ok(start >= 0);

const prefix = source.slice(0, start);
let body = source.slice(start);

assert.ok(
  !body.includes('CORSA_TRANSACTION_SAFETY_V1'),
  'Patch gia applicata'
);

function replaceOnce(from, to) {
  assert.equal(
    body.split(from).length,
    2,
    'Ancoraggio non univoco: ' + from
  );

  body = body.replace(from, to);
}

replaceOnce(
  `  const client = await pool.connect();
  try {
    await client.query('BEGIN');`,
  `  // CORSA_TRANSACTION_SAFETY_V1
  const client = await pool.connect();

  let discardClient = false;
  let commitStarted = false;
  let committed = false;

  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');`
);

replaceOnce(
  `    await client.query('COMMIT');
    const result =`,
  `    commitStarted = true;

    const commitResult = await client.query('COMMIT');

    if (commitResult.command !== 'COMMIT') {
      discardClient = true;

      throw Object.assign(
        new Error('TRANSACTION_NOT_COMMITTED'),
        {
          code: 'TURENTU_COMMIT_REJECTED',
          status: 503
        }
      );
    }

    committed = true;

    const result =`
);

replaceOnce(
  `  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }`,
  `  } catch (err) {

    if (!committed) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        discardClient = true;

        console.error(
          '[CORSA ROLLBACK FAILED]',
          corsa_id,
          rollbackError.code
        );
      }
    }

    if (commitStarted && !committed) {
      discardClient = true;

      console.error(
        '[CORSA COMMIT REQUIRES RECONCILIATION]',
        corsa_id,
        err.code
      );

      throw Object.assign(
        new Error(
          'TRANSACTION_COMMIT_REQUIRES_RECONCILIATION'
        ),
        {
          code: 'TRANSACTION_COMMIT_REQUIRES_RECONCILIATION',
          status: 503,
          cause: err
        }
      );
    }

    throw err;

  } finally {
    client.release(discardClient);
  }`
);

const backup = p + '.bak-transaction-safety-v1';

assert.ok(
  !fs.existsSync(backup),
  'Backup gia esistente'
);

fs.copyFileSync(p, backup);
fs.writeFileSync(p, prefix + body);

console.log('CORSA TRANSACTION SAFETY V1 PATCH PASS');
console.log('Backup:', backup);
console.log('DATABASE NON MODIFICATO');
console.log('NESSUNA CHIAMATA STRIPE');