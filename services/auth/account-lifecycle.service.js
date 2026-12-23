
import {
  inspectAccountFinancialStatus
} from '../payments/account-financial-guard.service.js';

import {
  anonymizeAccount
} from './anonymize-account.service.js';

// ACCOUNT_LIFECYCLE_V1

export async function activeCommitments(db, id) {
  const { rows } = await db.query(`
    WITH commitments AS (
      SELECT 'corse_attive' AS relation, 'corsa' AS tipo, c.id::text AS id,
        c.stato::text AS stato, c.start_datetime::timestamptz AS data
      FROM corse c JOIN veicolo v ON v.id = c.veicolo_id
      WHERE (c.stato = 'in_corso' OR (
        c.stato IN ('prenotabile', 'accettata', 'da_attivare') AND coalesce(c.fine_ciclo_operativo, c.arrivo_datetime,
          c.start_datetime + c.durata, c.start_datetime) >= now()
      )) AND (v.driver_id = $1 OR EXISTS (
        SELECT 1 FROM prenotazioni p WHERE p.corsa_id = c.id AND p.cliente_id = $1
      ))
      UNION ALL
      SELECT 'richieste_attive', 'richiesta', p.id::text, p.stato::text, p.expires_at::timestamptz
      FROM pending p JOIN veicolo v ON v.id = p.veicolo_id
      WHERE p.stato = 'pending' AND p.expires_at > now()
        AND (p.cliente_id = $1 OR v.driver_id = $1)
      UNION ALL
      SELECT 'popbus_attivo', 'riserva_popbus', r.id::text, r.stato::text, r.expires_at::timestamptz
      FROM popbus_riserve r JOIN corse c ON c.id = r.corsa_id
      JOIN veicolo v ON v.id = c.veicolo_id
      WHERE r.stato = 'riservata' AND r.expires_at > now()
        AND (r.cliente_id = $1 OR v.driver_id = $1)
      UNION ALL
      SELECT 'popbus_attivo', 'attivazione_popbus', a.id::text, a.stato::text, a.arrivo::timestamptz
      FROM popbus_attivazioni a
      WHERE a.autista_id = $1 AND a.stato IN ('in_attesa_autista', 'confermata') AND a.arrivo >= now()
      UNION ALL
      SELECT 'popbus_attivo', 'richiesta_popbus', r.id::text, r.stato::text, r.start_datetime::timestamptz
      FROM richieste_pop_bus r
      WHERE r.cliente_id = $1 AND r.stato IN ('in_attesa', 'in_lavorazione') AND r.start_datetime >= now()
      UNION ALL
      SELECT 'assegnazioni_attive', 'assegnazione', a.id::text, a.stato::text, upper(a.intervallo_operativo)
      FROM assegnazioni_conducenti a
      WHERE (a.operatore_id = $1 OR a.conducente_id = $1) AND a.stato = 'assegnata'
        AND upper(a.intervallo_operativo) > now()
    ), ranked AS (
      SELECT *, count(*) OVER (PARTITION BY relation)::int AS totale,
        row_number() OVER (PARTITION BY relation ORDER BY data DESC NULLS LAST, tipo, id) AS posizione
      FROM commitments
    )
    SELECT relation, tipo, id, stato, data, totale FROM ranked
    WHERE posizione <= 10 ORDER BY relation, posizione
  `, [id]);
  return rows;
}

export function describeCommitments(commitments) {
  return {
    dipendenze: [...new Set(commitments.map(item => item.relation))],
    blocchi: commitments,
  };
}



export async function inspectAccountLifecycleTx(db,id){

  const financial =
    await inspectAccountFinancialStatus(db,id);

  await db.query(
    'SELECT id FROM veicolo WHERE driver_id = $1 ORDER BY id FOR UPDATE NOWAIT',
    [id]
  );

  const operational =
    await activeCommitments(db,id);

  const blockers = [
    ...financial.blockers,
    ...new Set(
      operational.map(item=>item.relation)
    )
  ];

  return {
    eliminabile:blockers.length===0,
    financial,
    operational,
    blockers,
    ...describeCommitments(operational)
  };
}

export async function removeAccountTx(db,id){

  const result =
    await inspectAccountLifecycleTx(db,id);

  if(!result.eliminabile){

    return {
      success:false,
      ...result
    };
  }

  await db.query(
    "SET LOCAL turentu.anonimizzazione = 'on'"
  );

  await anonymizeAccount(db,id);

  return {
    success:true,
    eliminato:true,
    anonimizzato:true
  };
}
