import {parseDatabaseCents} from './money.service.js';
export async function getWalletBalance(client,userId) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('INVALID_WALLET_USER');
  const r = await client.query(
    `SELECT
      COALESCE((SELECT SUM(importo)*100 FROM public.transazioni_wallet WHERE utente_id=$1),0)::text AS balance_cents,
      COALESCE((SELECT SUM(importo_cents) FROM public.wallet_riserve WHERE utente_id=$1 AND stato=$2),0)::text AS reserved_cents`,
    [userId,'riservata']
  );
  const balanceCents=parseDatabaseCents(r.rows[0].balance_cents);
  const reservedCents=parseDatabaseCents(r.rows[0].reserved_cents);
  const availableCents=balanceCents-reservedCents;
  if (!Number.isSafeInteger(balanceCents) || !Number.isSafeInteger(reservedCents) || !Number.isSafeInteger(availableCents) || reservedCents<0) throw new Error('INVALID_WALLET_BALANCE');
  return {balanceCents,reservedCents,availableCents,overdrawn:availableCents<0};
}

export async function lockWalletUser(client,userId) {
  if (!Number.isSafeInteger(userId) || userId<=0) throw new Error('INVALID_WALLET_USER');
  const r=await client.query('SELECT id,eliminato_il FROM public.utente WHERE id=$1 FOR UPDATE',[userId]);
  if(r.rowCount!==1 || r.rows[0].eliminato_il!==null) throw new Error('WALLET_USER_UNAVAILABLE');
  return r.rows[0];
}
