// Operative NCC acceptance for an exact Wallet checkout; only synthetic TEST accounts.
import {walletOperationalEnabled,failOperational,assertOperationalAccount} from '../payments/wallet-extended-operational.service.js';
import {assertSessionMode} from '../payments/wallet-extended-mode.service.js';
import {lockWalletUser} from '../payments/wallet-balance.service.js';
import {decimalToCents} from '../payments/money.service.js';
import {runTransactionWithRetry} from '../payments/transaction-retry.service.js';
import {transitionArGroup} from './ar-coordinator.service.js';
import {lockCommercialVehicle} from '../production-guard/production-guard.repository.js';
import {verificaTurnoVeicolo} from '../popbus/v2/popbus-vehicle-availability.js';

const fail=failOperational;
const pos=x=>{const n=Number(x);if(!Number.isSafeInteger(n)||n<=0)fail('WALLET_EXTENDED_ID_INVALID');return n;};
const real=x=>x==null||x===''?NaN:Number(x);
const canon=x=>JSON.stringify(Object.fromEntries(Object.entries(x??{}).sort(([a],[b])=>a.localeCompare(b))));
function legQuote(row,leg){const q=row.tratte.find(x=>x.ar_tratta===leg);if(!q)fail('WALLET_EXTENDED_QUOTE_LEG_MISSING');return q;}
async function newRide(client,p,vehicle,choice,deps){
 const corsa=await deps.createCorsaFromPending(p,{id:vehicle.id,posti:vehicle.posti_totali,posti_totali:vehicle.posti_totali,lat_base:vehicle.lat_base,lon_base:vehicle.lon_base},client);
 const cycle=corsa.cicloOperativoNcc;
 if(!cycle||!corsa.prenotazioneCreataId)fail('WALLET_EXTENDED_CYCLE_UNVERIFIED');
 const availability=await client.query('SELECT start,fine,giorni_esclusi,inattivita FROM public.disponibilita_veicolo WHERE veicolo_id=$1 FOR UPDATE',[vehicle.id]);
 const start=Date.parse(cycle.inizio),end=Date.parse(cycle.fine);
 if(!Number.isFinite(start)||!Number.isFinite(end)||start>=end||!availability.rows.some(d=>verificaTurnoVeicolo(d,start,end)))fail('WALLET_EXTENDED_SHIFT_UNAVAILABLE');
 const options={escludi:[{fonte:'NCC',id:corsa.id}]};
 const overlap=await deps.verificaSovrapposizioniVeicolo(client,vehicle.id,cycle.inizio,cycle.fine,options);
 if(!overlap.disponibile||overlap.nonVerificabili?.length)fail('WALLET_EXTENDED_VEHICLE_CONFLICT');
 const base={lat:Number(vehicle.lat_base),lon:Number(vehicle.lon_base)};
 if(!Number.isFinite(base.lat)||!Number.isFinite(base.lon))fail('WALLET_EXTENDED_BASE_INVALID');
 const transfer=await deps.verificaTrasferimentiVeicolo(client,vehicle.id,{inizio:cycle.inizio,fine:cycle.fine,origine:base,destinazione:base},options);
 if(!transfer.compatibile||transfer.nonVerificabili?.length)fail('WALLET_EXTENDED_VEHICLE_TRANSFER_UNVERIFIED');
 if(process.env.NCC_CONDUCENTI_ENABLED==='true'||choice!=null){
  if(!['automatica','manuale','titolare'].includes(choice?.modalita))fail('WALLET_EXTENDED_DRIVER_SELECTION_REQUIRED');
  await deps.assegnaConducente(client,{operatoreId:vehicle.driver_id,veicoloId:vehicle.id,corsaId:corsa.id,inizio:cycle.inizio,fine:cycle.fine,modalita:choice.modalita,conducenteId:choice.modalita==='titolare'?vehicle.driver_id:choice.conducenteId,confermaDeroga:choice.confermaDeroga,motivoDeroga:choice.motivoDeroga,autorizzatoreId:choice.confermaDeroga===true?vehicle.driver_id:undefined});
 }
 return {corsa,bookingId:corsa.prenotazioneCreataId};
}
async function existingRide(client,p,vehicle,deps){
 const current=await client.query("SELECT * FROM public.corse WHERE id=$1 AND veicolo_id=$2 AND tipo_corsa='condivisa' AND stato='prenotabile' FOR UPDATE",[p.corsa_id,vehicle.id]);
 if(current.rowCount!==1)fail('WALLET_EXTENDED_EXISTING_RIDE_CHANGED');
 const corsa=current.rows[0];
 const tt=await client.query("SELECT t.*,a.arrivo_previsto AS arrivo_andata,a.distanza_km AS km_andata FROM public.corse_tratte t JOIN public.corse_tratte a ON a.corsa_id=t.corsa_id AND a.direzione='andata' WHERE t.id=$1 AND t.corsa_id=$2 FOR UPDATE OF t",[p.tratta_id,corsa.id]);
 if(tt.rowCount!==1)fail('WALLET_EXTENDED_SEGMENT_CHANGED');
 const t=tt.rows[0],startOffset=real(p.start_offset),endOffset=real(p.end_offset),startIdx=real(p.start_index_polyline),endIdx=real(p.end_index_polyline);
 if(!Number.isInteger(startIdx)||!Number.isInteger(endIdx)||startIdx<0||endIdx<=startIdx||!Number.isFinite(startOffset)||!Number.isFinite(endOffset)||startOffset<0||endOffset<=startOffset)fail('WALLET_EXTENDED_SEGMENT_INVALID');
 const duration=real(t.durata_secondi)*1000,metres=real(t.distanza_km)*1000,pickup=Date.parse(p.start_datetime);
 if(![duration,metres,pickup].every(Number.isFinite)||duration<=0||metres<=0||startOffset>metres||endOffset>metres*1.05)fail('WALLET_EXTENDED_SEGMENT_INVALID');
 let flex=null;
 if(t.stato_temporale==='flessibile'&&t.direzione==='ritorno'&&t.partenza_prevista==null&&t.prima_prenotazione_id==null){
   const km=real(t.km_andata),arrival=Date.parse(t.arrivo_andata),endCycle=Date.parse(corsa.fine_ciclo_operativo),buffer=km<=15?20:km<=30?30:km<=60?45:km<=100?60:km<=150?90:120;
   const start=pickup-duration*startOffset/metres;
   if(![km,arrival,endCycle,start].every(Number.isFinite)||km<=0||start<arrival||start>arrival+buffer*60000||start+duration>endCycle)fail('WALLET_EXTENDED_RETURN_WINDOW');
   flex={start:new Date(start),end:new Date(start+duration)};
 }else{
   const start=Date.parse(t.partenza_prevista);
   if(t.stato_temporale!=='programmato'||!Number.isFinite(start)||Math.abs(start+duration*startOffset/metres-pickup)>30*60000)fail('WALLET_EXTENDED_SEGMENT_CHANGED');
 }
 const booking=await deps.prenotaCorsa(corsa,p.cliente_id,p.posti_richiesti,{startIdx,endIdx,start_offset:startOffset,end_offset:endOffset,latSalita:Number(p.origine_lat),lonSalita:Number(p.origine_lon),latDiscesa:Number(p.destinazione_lat),lonDiscesa:Number(p.destinazione_lon),tratta_id:Number(t.id)},client,{ar_group_id:p.ar_group_id,ar_tratta:p.ar_tratta});
 if(!booking?.id)fail('WALLET_EXTENDED_BOOKING_MISSING');
 if(flex){const set=await client.query("UPDATE public.corse_tratte SET stato_temporale='programmato',partenza_prevista=$2,arrivo_previsto=$3,prima_prenotazione_id=$4 WHERE id=$1 AND stato_temporale='flessibile' AND partenza_prevista IS NULL AND prima_prenotazione_id IS NULL RETURNING id",[t.id,flex.start,flex.end,booking.id]);if(set.rowCount!==1)fail('WALLET_EXTENDED_RETURN_WINDOW_CHANGED');}
 return {corsa,bookingId:booking.id};
}
export async function acceptExtendedNccPending(pool,{pendingId,operatorId,choice=null},testDeps=null){
 if(!walletOperationalEnabled())fail('WALLET_EXTENDED_OPERATIONAL_DISABLED',503);
 pendingId=pos(pendingId);operatorId=pos(operatorId);
 const deps=testDeps??{...await import('../corsa/corsa.service.js'),...await import('../prenotazione/prenotazione.service.js'),...await import('./vehicle-commitments.service.js'),...await import('../conducenti/assegnazioni.service.js'),lockCommercialVehicle};
 return runTransactionWithRetry(pool,async client=>{
   const initial=await client.query('SELECT w.id,w.cliente_id FROM public.wallet_checkout_extended w JOIN public.wallet_extended_legs l ON l.checkout_id=w.id WHERE l.pending_id=$1',[pendingId]);
   if(initial.rowCount!==1)fail('WALLET_EXTENDED_PENDING_NOT_FOUND',404);
   const id=initial.rows[0].id, userId=Number(initial.rows[0].cliente_id);
   await lockWalletUser(client,userId);await assertOperationalAccount(client,userId);
   const wr=await client.query("SELECT * FROM public.wallet_checkout_extended WHERE id=$1 AND cliente_id=$2 AND operativa FOR UPDATE",[id,userId]);if(wr.rowCount!==1)fail('WALLET_EXTENDED_SESSION_NOT_FOUND');
   const row=wr.rows[0];assertSessionMode(row);if(row.tipo==='popbus'||row.stato==='rilasciata')fail('WALLET_EXTENDED_PENDING_NOT_AVAILABLE');
   const links=await client.query('SELECT l.*,p.veicolo_id,v.driver_id FROM public.wallet_extended_legs l JOIN public.pending p ON p.id=l.pending_id JOIN public.veicolo v ON v.id=p.veicolo_id WHERE l.checkout_id=$1 ORDER BY l.pending_id FOR UPDATE OF l',[id]);
   const selected=links.rows.find(x=>Number(x.pending_id)===pendingId);
   if(!selected||Number(selected.driver_id)!==operatorId)fail('WALLET_EXTENDED_OPERATOR_NOT_AUTHORIZED',403);
   if(links.rows.length!==row.tratte.length)fail('WALLET_EXTENDED_LEGS_INCOMPLETE');
   if(links.rows.every(l=>l.booking_id!=null)){await client.query('SELECT public.wallet_extended_assert($1)',[id]);return {checkoutId:id,confermata:true,replay:true,prenotazioni:links.rows.map(x=>x.booking_id)};}
   if(row.stato!=='riservata'||Date.parse(row.expires_at)<=Date.now())fail('WALLET_EXTENDED_EXPIRED');
   // Serialize all vehicle changes and revalidate the owner for both legs before publishing either.
   const vehicles=new Map();
   for(const vehicleId of [...new Set(links.rows.map(l=>pos(l.veicolo_id)))].sort((a,b)=>a-b)){
    const guard=await deps.lockCommercialVehicle(client,vehicleId);if(!guard.allowed)fail('WALLET_EXTENDED_COMMERCIAL_DENIED');
    const v=await client.query('SELECT id,driver_id,posti_totali,ST_Y(coord::geometry) AS lat_base,ST_X(coord::geometry) AS lon_base FROM public.veicolo WHERE id=$1 FOR UPDATE',[vehicleId]);if(v.rowCount!==1)fail('WALLET_EXTENDED_VEHICLE_NOT_FOUND');vehicles.set(vehicleId,v.rows[0]);
   }
   if(Number(vehicles.get(pos(selected.veicolo_id)).driver_id)!==operatorId)fail('WALLET_EXTENDED_OPERATOR_NOT_AUTHORIZED',403);
   if(selected.operator_id!=null&&(Number(selected.operator_id)!==operatorId||canon(selected.scelta_conducente)!==canon(choice)))fail('WALLET_EXTENDED_ACCEPTANCE_CONFLICT');
   if(selected.operator_id==null){const u=await client.query('UPDATE public.wallet_extended_legs SET operator_id=$3,accepted_at=now(),scelta_conducente=$4::jsonb WHERE checkout_id=$1 AND ar_tratta=$2 AND operator_id IS NULL RETURNING *',[id,selected.ar_tratta,operatorId,JSON.stringify(choice)]);if(u.rowCount!==1)fail('WALLET_EXTENDED_ACCEPTANCE_CONFLICT');Object.assign(selected,u.rows[0]);}
   if(links.rows.some(l=>l.operator_id==null))return {checkoutId:id,confermata:false,accettazione_provvisoria:true};
   if(row.ar)await transitionArGroup(client,id,'in_attesa','pronto',userId);
   const bookings=[];
   for(const leg of links.rows){
    const v=vehicles.get(pos(leg.veicolo_id));if(Number(v.driver_id)!==Number(leg.operator_id))fail('WALLET_EXTENDED_OPERATOR_CHANGED');
    const pr=await client.query(`SELECT *,ST_Y(origine::geometry) AS origine_lat,ST_X(origine::geometry) AS origine_lon,ST_Y(destinazione::geometry) AS destinazione_lat,ST_X(destinazione::geometry) AS destinazione_lon,extract(epoch from durata)/60 AS durata_minuti FROM public.pending WHERE id=$1 FOR UPDATE`,[leg.pending_id]);
    const p=pr.rows[0],q=legQuote(row,leg.ar_tratta);
    if(!p||p.stato!=='pending'||Date.parse(p.expires_at)<=Date.now()||Number(p.cliente_id)!==userId||Number(p.veicolo_id)!==Number(v.id)||p.tipo_corsa!==row.tipo||Number(p.posti_richiesti)!==q.count||decimalToCents(String(p.prezzo))!==q.prezzo_cents||p.payment_intent_id!=='wext:'+leg.request_token||Number(p.posti_richiesti)>Number(v.posti_totali))fail('WALLET_EXTENDED_PENDING_CHANGED');
    const result=p.corsa_id==null?await newRide(client,p,v,leg.scelta_conducente,deps):await existingRide(client,p,v,deps);
    const bookingId=pos(result.bookingId),rideId=pos(result.corsa.id);
    if(row.tipo==='privata'){const frozen=await client.query('UPDATE public.prenotazioni SET prezzo_totale=$2 WHERE id=$1 AND cliente_id=$3 AND corsa_id=$4 AND (prezzo_totale IS NULL OR prezzo_totale=$2::numeric) RETURNING id',[bookingId,p.prezzo,userId,rideId]);if(frozen.rowCount!==1)fail('WALLET_EXTENDED_PRIVATE_PRICE_CONFLICT');}
    const b=await client.query('SELECT prezzo_totale,cliente_id,corsa_id,ar_group_id,ar_tratta FROM public.prenotazioni WHERE id=$1 AND corsa_id=$2 FOR UPDATE',[bookingId,rideId]);
    const price=b.rowCount===1?decimalToCents(String(b.rows[0].prezzo_totale)):0;
    if(price<=0||price>q.massimo_cents||(row.tipo==='privata'&&price!==q.prezzo_cents)||Number(b.rows[0].cliente_id)!==userId||b.rows[0].ar_group_id!==(row.ar?id:null)||b.rows[0].ar_tratta!==(row.ar?leg.ar_tratta:null))fail('WALLET_EXTENDED_FINAL_PRICE_INVALID');
    await client.query("UPDATE public.pending SET stato='accettata',corsa_id=$2 WHERE id=$1 AND stato='pending'",[p.id,rideId]);
    await client.query('UPDATE public.wallet_extended_legs SET booking_id=$3 WHERE checkout_id=$1 AND ar_tratta=$2 AND booking_id IS NULL',[id,leg.ar_tratta,bookingId]);
    await client.query('INSERT INTO public.chat_threads(corsa_id,cliente_id,driver_id,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT DO NOTHING',[rideId,userId,v.driver_id]);
    const stops=[{tipo:'ritiro',cliente_id:userId,lat:Number(p.origine_lat),lon:Number(p.origine_lon),indirizzo:p.origine_address},{tipo:'rilascio',cliente_id:userId,lat:Number(p.destinazione_lat),lon:Number(p.destinazione_lon),indirizzo:p.destinazione_address}];
    await client.query("UPDATE public.corse SET fermate_pianificate=coalesce(fermate_pianificate,'[]'::jsonb)||$2::jsonb WHERE id=$1",[rideId,JSON.stringify(stops)]);
    bookings.push({tratta:leg.ar_tratta,bookingId,corsaId:rideId});
   }
   if(row.ar)await transitionArGroup(client,id,'pronto','confermato',userId);
   await client.query('SELECT public.wallet_extended_assert($1)',[id]);
   return {checkoutId:id,confermata:true,prenotazioni:bookings};
 });
}
