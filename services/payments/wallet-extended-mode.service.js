// Independent switches: disable new checkouts without disabling settlement of existing rides.
let liveSchemaReady=false;
export async function initializeWalletExtendedLiveReadiness(pool){
 liveSchemaReady=false;
 try{const r=await pool.query(`SELECT to_regclass('public.wallet_extended_shared_cancellations') IS NOT NULL AND to_regclass('public.wallet_extended_contabilita_live') IS NOT NULL AND to_regclass('public.wallet_extended_compensazioni_live') IS NOT NULL AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='wallet_checkout_extended' AND column_name='ambiente_checkout') AND NOT EXISTS(SELECT 1 FROM (VALUES ('wallet_extended_environment_guard'),('wallet_extended_frozen_booking'),('wallet_extended_frozen_ride'),('wallet_extended_shared_cancel_identity'),('wallet_extended_shared_cancel_deferred'),('wallet_extended_shared_cancel_mark'),('wallet_extended_ride_guard')) AS needed(name) WHERE NOT EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgname=needed.name AND t.tgenabled IN ('O','A'))) AS ready`);liveSchemaReady=r.rows?.[0]?.ready===true;}catch{}
 return {ready:liveSchemaReady};
}
const on=(name,env)=>env[name]==='true';
const stripeMode=(env,kind)=>env.STRIPE_SECRET_KEY?.startsWith('sk_'+kind+'_')===true;
export const operationalTestEnabled=(env=process.env)=>env.NODE_ENV==='test'&&on('WALLET_BOOKING_ENABLED',env)&&on('WALLET_EXTENDED_TEST_ENABLED',env)&&on('WALLET_EXTENDED_OPERATIONAL_TEST_ENABLED',env)&&stripeMode(env,'test');
export const operationalLiveEnabled=(env=process.env)=>env.NODE_ENV==='production'&&stripeMode(env,'live')&&on('WALLET_EXTENDED_LIVE_PROCESSING_ENABLED',env)&&liveSchemaReady;
export const operationalMode=(env=process.env)=>operationalTestEnabled(env)?'TEST':operationalLiveEnabled(env)?'LIVE':null;
export const liveScopeEnabled=(type,ar,env=process.env)=>operationalLiveEnabled(env)&&on('WALLET_EXTENDED_LIVE_CHECKOUT_ENABLED',env)&&on('WALLET_BOOKING_ENABLED',env)&&((type==='privata'&&ar&&on('WALLET_EXTENDED_LIVE_PRIVATE_AR_ENABLED',env))||(type==='condivisa'&&on('WALLET_EXTENDED_LIVE_SHARED_ENABLED',env))||(type==='popbus'&&ar&&on('WALLET_EXTENDED_LIVE_POPBUS_AR_ENABLED',env)&&on('POPBUS_BOOKING_ENABLED',env)&&on('POPBUS_WALLET_ENABLED',env)&&on('POPBUS_ADMIN_CANCELLATION_ENABLED',env)&&on('POPBUS_AR_FINALIZATION_ENABLED',env)));
export const liveScopes=(env=process.env)=>({privateAR:liveScopeEnabled('privata',true,env),sharedSingle:liveScopeEnabled('condivisa',false,env),sharedAR:liveScopeEnabled('condivisa',true,env),popbusAR:liveScopeEnabled('popbus',true,env)});
export const liveCheckoutEnabled=(env=process.env)=>Object.values(liveScopes(env)).some(Boolean);
export function accountMatchesMode(account,mode){return account?.eliminato_il===null&&(mode==='TEST'?account.ambiente_operativo==='test':mode==='LIVE'&&['produzione','non_classificato'].includes(account.ambiente_operativo));}
export function assertSessionMode(row,env=process.env){const mode=operationalMode(env);if(!mode||(row.ambiente_checkout??'TEST')!==mode)throw Object.assign(Error('WALLET_EXTENDED_ENVIRONMENT_MISMATCH'),{code:'WALLET_EXTENDED_ENVIRONMENT_MISMATCH',status:409});return mode;}
