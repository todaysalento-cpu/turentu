import {centsToDecimal,parseDatabaseCents} from './money.service.js';
import {lockWalletUser,getWalletBalance} from './wallet-balance.service.js';

async function lockReservation(client,userId,reservationId){
  await lockWalletUser(client,userId);
  const r=await client.query('SELECT * FROM public.wallet_riserve WHERE id=$1 AND utente_id=$2 FOR UPDATE',[reservationId,userId]);
  if(r.rowCount!==1)throw Error('WALLET_RESERVATION_NOT_FOUND');
  return r.rows[0];
}

export async function captureWallet(client,{userId,reservationId,amountCents}){
  if(!Number.isSafeInteger(amountCents)||amountCents<=0)throw Error('INVALID_CAPTURE_AMOUNT');
  const r=await lockReservation(client,userId,reservationId);
  if(r.stato==='catturata'){
    if(parseDatabaseCents(r.catturato_cents)!==amountCents)throw Error('WALLET_CAPTURE_CONFLICT');
    const t=await client.query('SELECT id FROM public.transazioni_wallet WHERE id=$1 AND utente_id=$2 AND importo=$3::numeric AND tipo=$4 AND riferimento_id=$5',[r.transazione_id,userId,centsToDecimal(-amountCents),'CATTURA_RISERVA',r.id]);
    if(t.rowCount!==1)throw Error('WALLET_CAPTURE_INTEGRITY_ERROR');
    return {reservation:r,alreadyCaptured:true};
  }
  if(r.stato!=='riservata')throw Error('WALLET_RESERVATION_CLOSED');
  if(amountCents>parseDatabaseCents(r.importo_cents))throw Error('WALLET_CAPTURE_EXCEEDS_RESERVATION');
  const balance=await getWalletBalance(client,userId);
  if(balance.overdrawn)throw Error('WALLET_BALANCE_INTEGRITY_ERROR');
  const t=await client.query('INSERT INTO public.transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,$2,$3,$4) RETURNING id',[userId,centsToDecimal(-amountCents),'CATTURA_RISERVA',r.id]);
  const updated=await client.query('UPDATE public.wallet_riserve SET stato=$2,catturato_cents=$3,transazione_id=$4,closed_at=now(),updated_at=now() WHERE id=$1 AND stato=$5 RETURNING *',[r.id,'catturata',amountCents,t.rows[0].id,'riservata']);
  if(updated.rowCount!==1)throw Error('WALLET_CAPTURE_UPDATE_FAILED');
  return {reservation:updated.rows[0],alreadyCaptured:false};
}

export async function releaseWallet(client,{userId,reservationId}){
  const r=await lockReservation(client,userId,reservationId);
  if(r.stato==='rilasciata')return {reservation:r,alreadyReleased:true};
  if(r.stato!=='riservata')throw Error('WALLET_RESERVATION_CLOSED');
  const updated=await client.query('UPDATE public.wallet_riserve SET stato=$2,closed_at=now(),updated_at=now() WHERE id=$1 AND stato=$3 RETURNING *',[r.id,'rilasciata','riservata']);
  if(updated.rowCount!==1)throw Error('WALLET_RELEASE_UPDATE_FAILED');
  return {reservation:updated.rows[0],alreadyReleased:false};
}
