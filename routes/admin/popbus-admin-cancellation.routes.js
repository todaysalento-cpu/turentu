import express from 'express';
import {beginPopbusAdminCancellation,reconcilePopbusAdminCancellation,getPopbusAdminCancellation} from '../../services/payments/popbus-admin-cancellation.service.js';
// Dependency injection: route tests cannot contact Stripe or production DB.
export function createPopbusAdminCancellationRouter({pool,authenticate,requireAdmin,stripeFactory,removeRide=async()=>{},deliver=async()=>{},newEnabled=()=>false}){
 const router=express.Router();
 router.use(authenticate,requireAdmin);
 const response=fn=>async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
   const schema=await pool.query("SELECT to_regclass('public.popbus_admin_cancellations') IS NOT NULL AND to_regclass('public.popbus_admin_cancel_payments') IS NOT NULL AND to_regprocedure('public.popbus_admin_cancel_assert(integer)') IS NOT NULL AS ready");
   if(schema.rows[0]?.ready!==true)return res.status(503).json({error:'Annullamento amministrativo non disponibile',code:'POPBUS_ADMIN_CANCELLATION_DISABLED'});
   const result=await fn(req);
   if(!result)return res.status(404).json({error:'Annullamento non trovato'});
   return res.status(result.stato==='rilascio_in_attesa'?202:200).json(result);
  }catch(e){const status=[400,403,404,409,503].includes(e.status)?e.status:500;
   return res.status(status).json({error:status===500?'Annullamento non completato: verificare lo stato prima di riprovare':e.code,code:status===500?'POPBUS_CANCEL_CHECK_REQUIRED':e.code});}
 };
 const dispatch=async(notifications,rideId)=>{
  for(const n of notifications||[]){try{await deliver(n,{role:'cliente',title:'Corsa PopBus annullata',data:{corsaId:rideId}})}catch{/* notification persisted in same DB transaction */}}
 };
 router.get('/:id/annullamento-popbus',response(req=>getPopbusAdminCancellation(pool,{rideId:req.params.id,adminId:req.user.id})));
 router.post('/:id/annulla-popbus',response(async req=>{
   const args={rideId:req.params.id,adminId:req.user.id,reason:req.body?.motivo,allowNew:newEnabled()};
   const initial=await beginPopbusAdminCancellation(pool,args);
   // Ride is already durably canceled; retry the cache invalidation even on repeat.
   let cachePending=false;try{await removeRide(args.rideId)}catch{cachePending=true;}
   await dispatch(initial.notifications,args.rideId);
   if(initial.stato==='completato'){const {notifications,...status}=initial;return {...status,cachePending};}
   // Network calls only after the durable cancellation commit; every retry retrieves identity/status.
   let stripe=null,live=null;try{({stripe,live}=stripeFactory());}catch{}
   const result=await reconcilePopbusAdminCancellation(pool,{rideId:args.rideId,adminId:args.adminId,stripe,live});
   await dispatch(result.notifications,args.rideId); const {notifications,...status}=result;return {...status,cachePending};
 }));
 return router;
}
