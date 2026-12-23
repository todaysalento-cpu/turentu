import fs from 'node:fs';
import assert from 'node:assert/strict';

const p = 'routes/corse.routes.js';
const source = fs.readFileSync(p, 'utf8');

assert.ok(
  !source.includes('CORSA_API_RECONCILIATION_V1'),
  'Patch gia applicata'
);

const start = source.indexOf(
  "corseRouter.post('/:id/start'"
);

assert.ok(start >= 0);

const prefix = source.slice(0, start);
let body = source.slice(start);

const anchor = `    const status = [400, 401, 403, 404, 409].includes(Number(err.status))`;

assert.equal(body.split(anchor).length, 3);

const replacement = `    // CORSA_API_RECONCILIATION_V1
    if (
      err.code === 'TRANSACTION_COMMIT_REQUIRES_RECONCILIATION' ||
      err.code === 'TURENTU_COMMIT_REJECTED'
    ) {
      res.set('Cache-Control', 'no-store');

      return res.status(503).json({
        success: false,
        code: 'CORSA_RECONCILIATION_REQUIRED',
        error: 'Esito operazione da verificare',
        retryable: false,
        reconciliationRequired: true
      });
    }

${anchor}`;

body = body.split(anchor).join(replacement);

const backup = p + '.bak-api-reconciliation-v1';

assert.ok(!fs.existsSync(backup));

fs.copyFileSync(p, backup);
fs.writeFileSync(p, prefix + body);

console.log('CORSA API RECONCILIATION V1 PATCH PASS');
console.log('DATABASE NON MODIFICATO');
console.log('NESSUNA CHIAMATA STRIPE');