import {parseDatabaseCents} from './money.service.js';
import {getWalletBalance,lockWalletUser} from './wallet-balance.service.js';

export async function reserveWallet(client,{userId,service,referenceId,amountCents}) {
  if(!Number.isSafeInteger(amountCents)||amountCents<=0) throw Error('INVALID_RESERVATION_AMOUNT');
  if(typeof service!=='string'||!service.trim()||typeof referenceId!=='string'||!referenceId.trim()) throw Error('INVALID_RESERVATION_REFERENCE');
  service=service.trim();
  referenceId=referenceId.trim();
  await lockWalletUser(client,userId);
  const ownership=await client.query('SELECT utente_id FROM public.wallet_riserve WHERE servizio=$1 AND riferimento_id=$2',[service,referenceId]);
  if(ownership.rowCount>0&&Number(ownership.rows[0].utente_id)!==userId)throw Error('WALLET_RESERVATION_CONFLICT');
  const existing=await client.query('SELECT * FROM public.wallet_riserve WHERE servizio=$1 AND riferimento_id=$2 AND utente_id=$3 FOR UPDATE',[service,referenceId,userId]);
  if(existing.rowCount>0){
    const r=existing.rows[0];
    if(Number(r.utente_id)!==userId||parseDatabaseCents(r.importo_cents)!==amountCents) throw Error('WALLET_RESERVATION_CONFLICT');
    if(r.stato!=='riservata') throw Error('WALLET_RESERVATION_CLOSED');
    return {reservation:r,alreadyReserved:true};
  }
  const balance=await getWalletBalance(client,userId);
  if(balance.availableCents<amountCents) throw Error('WALLET_INSUFFICIENT_FUNDS');
  const result=await client.query('INSERT INTO public.wallet_riserve (utente_id,servizio,riferimento_id,importo_cents) VALUES ($1,$2,$3,$4) ON CONFLICT (servizio,riferimento_id) DO NOTHING RETURNING *',[userId,service,referenceId,amountCents]);
  if(result.rowCount!==1)throw Error('WALLET_RESERVATION_CONFLICT');
  return {reservation:result.rows[0],alreadyReserved:false};
}
