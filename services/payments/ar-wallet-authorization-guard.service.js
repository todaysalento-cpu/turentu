import {getWalletBalance} from './wallet-balance.service.js';
import {parseDatabaseCents} from './money.service.js';
export async function assertArWalletAuthorization(client,payment){
  if(!payment||payment.metodo!=='wallet'||payment.stato!=='autorizzato'||!payment.id||!payment.wallet_reservation_id)throw Error('AR_WALLET_AUTHORIZATION_INVALID');
  const userId=Number(payment.cliente_id);
  if(!Number.isSafeInteger(userId)||userId<=0)throw Error('AR_WALLET_OWNER_INVALID');
  const u=await client.query('SELECT id,eliminato_il FROM public.utente WHERE id=$1 FOR UPDATE NOWAIT',[userId]);
  if(u.rowCount!==1||u.rows[0].eliminato_il!==null)throw Error('AR_WALLET_USER_UNAVAILABLE');
  const r=await client.query('SELECT * FROM public.wallet_riserve WHERE id=$1 FOR UPDATE NOWAIT',[payment.wallet_reservation_id]);
  if(r.rowCount!==1)throw Error('AR_WALLET_RESERVATION_NOT_FOUND');
  const reservation=r.rows[0];
  if(reservation.stato!=='riservata')throw Error('AR_WALLET_RESERVATION_INACTIVE');
  if(Number(reservation.utente_id)!==userId||reservation.servizio!=='viaggi_ar'||reservation.riferimento_id!==payment.ar_group_id)throw Error('AR_WALLET_RESERVATION_MISMATCH');
  const authorizedCents=parseDatabaseCents(payment.importo_autorizzato_cents);
  if(authorizedCents<=0||parseDatabaseCents(reservation.importo_cents)!==authorizedCents)throw Error('AR_WALLET_RESERVATION_AMOUNT_MISMATCH');
  await client.query('SELECT public.ar_assert_wallet_consistency($1)',[payment.id]);
  const balance=await getWalletBalance(client,userId);
  if(balance.overdrawn||balance.reservedCents<authorizedCents)throw Error('AR_WALLET_COVERAGE_INVALID');
  return {valid:true,authorizedCents,reservationId:reservation.id};
}
