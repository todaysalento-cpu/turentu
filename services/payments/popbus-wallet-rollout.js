// A new Wallet authorization is enabled only by explicit server configuration and
// a successful startup check of the actual 133-136 schema. Never expose a client
// capability based on a client-supplied flag, and never gate recovery/settlement.
let schemaReady=false;
const enabled=()=>process.env.POPBUS_WALLET_ENABLED==='true'&&process.env.POPBUS_ADMIN_CANCELLATION_ENABLED==='true';
const readinessSql=`WITH requirements(rel,trigger_name,deferred) AS (VALUES
 ('richieste_pop_bus','popbus_hold_request_identity',false),
 ('richieste_pop_bus','popbus_hold_request_consistency',true),
 ('popbus_wallet_hold','popbus_hold_binding_consistency',true),
 ('popbus_wallet_hold','popbus_hold_immutable',false),
 ('popbus_wallet_hold','popbus_hold_truncate',false),
 ('wallet_riserve','popbus_hold_reservation_consistency',true),
 ('booking_idempotency','popbus_hold_attempt_consistency',true),
 ('popbus_wallet_hold','popbus_hold_requires_attempt',true),
 ('pagamenti','popbus_hold_payment_identity',false),
 ('pagamenti','popbus_hold_payment_consistency',true),
 ('richieste_pop_bus','popbus_hold_quote_identity',false),
 ('corse','popbus_hold_ride_consistency',true),
 ('prenotazioni','popbus_hold_booking_consistency',true),
 ('popbus_wallet_cancel_queue','popbus_wallet_cancel_queue_immutable',false),
 ('popbus_wallet_cancel_queue','popbus_wallet_cancel_queue_truncate',false),
 ('popbus_wallet_cancel_queue','popbus_wallet_cancel_queue_guard',false),
 ('popbus_admin_cancellations','popbus_admin_cancel_coverage',true),
 ('popbus_admin_cancellations','popbus_admin_cancel_insert',false),
 ('popbus_admin_cancel_payments','popbus_admin_cancel_job_coverage',true),
 ('popbus_admin_cancel_payments','popbus_admin_cancel_job_identity',false),
 ('corse','popbus_admin_cancel_ride_terminal',false),
 ('prenotazioni','popbus_admin_cancel_booking_guard',false),
 ('pagamenti','popbus_admin_cancel_payment_guard',false),
 ('pagamenti','popbus_admin_cancel_payment_check',true),
 ('richieste_pop_bus','popbus_admin_cancel_request_guard',false),
 ('richieste_pop_bus','popbus_hold_cancel_conversion',false)
)
SELECT to_regclass('public.wallet_ricariche') IS NOT NULL
 AND to_regclass('public.booking_attempt_cancellations') IS NOT NULL
 AND to_regclass('public.popbus_admin_cancellations') IS NOT NULL
 AND to_regclass('public.popbus_admin_cancel_payments') IS NOT NULL
 AND to_regprocedure('public.popbus_admin_cancel_assert(integer)') IS NOT NULL
 AND to_regclass('public.popbus_wallet_hold') IS NOT NULL
 AND to_regclass('public.popbus_wallet_cancel_queue') IS NOT NULL
 AND to_regclass('public.booking_idempotency_popbus_request_unique') IS NOT NULL
 AND to_regprocedure('public.popbus_hold_assert(bigint)') IS NOT NULL
 AND to_regprocedure('public.popbus_hold_attempt_assert(bigint)') IS NOT NULL
 AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='pagamenti' AND column_name='popbus_wallet_request_id')
 AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='booking_idempotency' AND column_name='popbus_request_id')
 AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.pagamenti') AND conname='popbus_wallet_no_stripe_ref' AND convalidated)
 AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.popbus_wallet_hold') AND conname='popbus_wallet_hold_owner_unique' AND convalidated)
 AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.booking_idempotency') AND conname='booking_idempotency_payment_method_check' AND convalidated AND pg_get_constraintdef(oid) LIKE '%wallet_popbus%')
 AND NOT EXISTS(SELECT 1 FROM requirements r WHERE NOT EXISTS(SELECT 1 FROM pg_trigger t
  WHERE t.tgrelid=to_regclass('public.'||r.rel) AND t.tgname=r.trigger_name AND t.tgenabled IN ('O','A')
    AND (NOT r.deferred OR (t.tgdeferrable AND t.tginitdeferred)))) AS ready`;
export const popbusWalletReady=()=>enabled()&&schemaReady;
export async function initializePopbusWalletReadiness(pool){
  schemaReady=false;
  if(!enabled())return {ready:false,reason:'flag_off'};
  try{
    const result=await pool.query({text:readinessSql,query_timeout:5000});
    schemaReady=result.rows?.length===1&&result.rows[0].ready===true;
    return {ready:schemaReady,reason:schemaReady?'ready':'schema_incomplete'};
  }catch{ return {ready:false,reason:'schema_check_failed'}; }
}
function validMoney(value){if(typeof value!=='number'&&!(typeof value==='string'&&/^\d+(?:\.\d{1,2})?$/.test(value)))return false;const n=Number(value);return Number.isFinite(n)&&n>0&&Number.isSafeInteger(Math.round(n*100))&&Math.abs(n*100-Math.round(n*100))<1e-6;}
export function isL2WalletQuote(quote){
 const price=quote?.prezzo,cap=quote?.prezzo_massimo_popbus??price;
 return quote?.tipo==='pop-bus' && /^virtual_pop_catalogo_[0-9a-f]{16}_(standard|express|saver)$/.test(String(quote.id))
   && quote.livello_popbus==='L2' && quote.evento_id==null && quote.corsa_id==null
   && quote.fermate_catalogo_prenotabili===true && quote.punti_da_confermare===true
   && (quote.prezzo_massimo_popbus==null||typeof quote.prezzo_massimo_popbus==='number')
   && validMoney(price)&&validMoney(cap)&&Number(cap)>=Number(price);
}

// Never forward a stale capability from an earlier quote/cache.
export function withPopbusWalletCapability(quote,commercialReady){
  const {wallet_popbus_eligible:_discard,...clean}=quote;
  return commercialReady===true&&popbusWalletReady()&&isL2WalletQuote(clean)?{...clean,wallet_popbus_eligible:true}:clean;
}
