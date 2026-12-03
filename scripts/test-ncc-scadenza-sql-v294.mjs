
import 'dotenv/config';
import pg from 'pg';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { Client } = pg;

assert.ok(process.env.DATABASE_URL, 'DATABASE_URL mancante');

const source = readFileSync(
  'services/ncc-geografia-prenotazioni.service.js',
  'utf8'
);

const match = source.match(
  /-- NCC_SCADENZA_SQL_ATOMIC_V294A648B96\s+AND \([\s\S]*?\n\s*\)/
);

assert.ok(match, 'Protezione SQL non trovata');

const condizione = match[0]
  .replace('$8', '$1')
  .replace('$9', '$2')
  .replaceAll('$11', '$3');

const client = new Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 15000,
  ssl: { rejectUnauthorized: true }
});

let passati = 0;

try {
  await client.connect();
  await client.query('BEGIN');
  await client.query("SET LOCAL statement_timeout = '5000ms'");
  await client.query("SET LOCAL lock_timeout = '1000ms'");

  await client.query(`
    CREATE TEMP TABLE ncc_test_s06 (
      id integer PRIMARY KEY,
      stato text,
      fonte text,
      scadenza timestamptz
    ) ON COMMIT DROP
  `);

  await client.query(`
    INSERT INTO pg_temp.ncc_test_s06
    VALUES (1, 'DA_ELABORARE', NULL, NULL)
  `);

  const aggiorna = (stato, fonte, scadenza) =>
    client.query(`
      UPDATE pg_temp.ncc_test_s06
      SET stato = $1,
          fonte = $2,
          scadenza = $3::timestamptz
      WHERE id = 1
      ${condizione}
      RETURNING *
    `, [stato, fonte, scadenza]);

  const verifica = (nome, condizione) => {
    assert.ok(condizione, nome);
    passati++;
    console.log('PASS', nome);
  };

  const { rows: [tempi] } = await client.query(`
    SELECT
      clock_timestamp() + interval '1 hour' AS futura,
      clock_timestamp() - interval '1 hour' AS passata
  `);

  const futura = tempi.futura;
  const passata = tempi.passata;

  let r = await aggiorna(
    'VALIDATO_AUTO', 'GOOGLE_GEOCODING', futura
  );

  verifica('S06.1 - SCADENZA FUTURA', r.rowCount === 1);

  verifica(
    'S06.2 - SCADENZA ORIGINALE CONSERVATA',
    r.rows[0].scadenza.getTime() === futura.getTime()
  );

  r = await aggiorna(
    'VALIDATO_AUTO', 'GOOGLE_GEOCODING', futura
  );

  verifica(
    'S06.3 - RIUSO SENZA RINNOVO',
    r.rowCount === 1 &&
    r.rows[0].scadenza.getTime() === futura.getTime()
  );

  r = await aggiorna(
    'VALIDATO_AUTO', 'GOOGLE_GEOCODING', passata
  );

  verifica('S06.4 - SCADENZA PASSATA BLOCCATA', r.rowCount === 0);

  r = await aggiorna(
    'VALIDATO_AUTO', 'GOOGLE_GEOCODING', null
  );

  verifica('S06.5 - SCADENZA ASSENTE BLOCCATA', r.rowCount === 0);

  const { rows: [breve] } = await client.query(`
    SELECT clock_timestamp() + interval '1 second' AS scadenza
  `);

  await client.query('SELECT pg_sleep(1.5)');

  r = await aggiorna(
    'VALIDATO_AUTO', 'GOOGLE_GEOCODING', breve.scadenza
  );

  verifica(
    'S06.6 - SCADENZA DURANTE TRANSAZIONE BLOCCATA',
    r.rowCount === 0
  );

  r = await aggiorna(
    'VALIDATO_AUTO', 'OPENSTREETMAP_TERMINAL', null
  );

  verifica('S06.7 - ECCEZIONE TERMINALE BDS', r.rowCount === 1);

  r = await aggiorna(
    'VALIDATO_MANUALE', 'GOOGLE_GEOCODING', null
  );

  verifica('S06.8 - ECCEZIONE MANUALE', r.rowCount === 1);

  r = await aggiorna(
    'VALIDATO_CATALOGO', 'CATALOGO_TURENTU', null
  );

  verifica('S06.9 - ECCEZIONE CATALOGO', r.rowCount === 1);

} catch (error) {
  console.error('FAIL:', error.message);
  process.exitCode = 1;
} finally {
  try {
    await client.query('ROLLBACK');

    const { rows: [check] } = await client.query(`
      SELECT to_regclass('pg_temp.ncc_test_s06') IS NULL AS rimossa
    `);

    assert.equal(check.rimossa, true);
    passati++;
    console.log('PASS S06.10 - ROLLBACK E TABELLA RIMOSSA');
  } catch (error) {
    console.error('ERRORE CLEANUP:', error.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

console.log('RISULTATO:', passati + '/10');
console.log('SCRITTURE SU TABELLE OPERATIVE: 0');
console.log('CHIAMATE GOOGLE: 0');
console.log('CHIAMATE OSM: 0');
