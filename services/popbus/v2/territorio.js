import {isExtendedWalletReference,inspectExtendedPopbusAuthorizationTx} from '../../payments/wallet-extended-operational.service.js';
import { rileggiLivello, livelliAttivi } from '../../search/popbus-livelli.js';
import { dynamicL1 } from '../../search/popbus-l1.js';
import { validatePixelStops } from '../../pixel/pixel.validation.service.js';
import { isPopbusWalletHold } from '../../payments/popbus-wallet-settlement.service.js';
import { lockWalletUser,getWalletBalance } from '../../payments/wallet-balance.service.js';
import { closePopbusWalletAttemptTx } from '../../payments/popbus-wallet-attempt.service.js';
import { runTransactionWithRetry } from '../../payments/transaction-retry.service.js';

// Authorizations never move to a different stop. A changed point requires a new checkout.
export async function sameStops(client, r) {
  const snapshot = r.territorio_snapshot;
  if (!snapshot?.salita || !snapshot.discesa) return false;
  const event = r.evento_id ?? r.origine_richiesta?.evento_id;
  const direction = r.origine_richiesta?.evento_tratta;
  const key = r.origine_fermata_id + '>' + r.destinazione_fermata_id;
  if (!snapshot.livello && dynamicL1()) {
    const linked = await client.query('SELECT 1 FROM public.pixel_fermate_tratte WHERE fermata_id=ANY($1::bigint[]) LIMIT 1',
      [[r.origine_fermata_id,r.destinazione_fermata_id]]);
    if (linked.rows.length) return false;
  } else if (!snapshot.livello && !process.env.POPBUS_L1_PAIRS?.split(',').some(p=>p.trim()===key)) return false;
  if (event) {
    const node = direction==='ritorno' ? r.origine_nodo_territoriale_id : r.destinazione_nodo_territoriale_id;
    const match = await client.query(`SELECT 1 FROM public.eventi e JOIN public.nodi_territoriali n ON n.evento_id=e.id
      WHERE e.id=$1 AND n.id=$2 AND e.stato='approvato' AND
      (CASE WHEN $3='ritorno' THEN CASE WHEN e.data_fine>e.data_inizio THEN e.data_fine + interval '30 minutes' <= $4 ELSE $5::boolean AND e.data_inizio=$6::timestamptz AND $4::timestamptz>=e.data_inizio+interval '30 minutes' AND $4::timestamptz<=e.data_inizio+interval '24 hours' END ELSE e.data_inizio > $4 END)
      FOR SHARE OF n,e`,[event,node,direction,r.start_datetime, snapshot.evento_dinamico===true && String(snapshot.richiesta?.evento_id)===String(event) && snapshot.richiesta?.evento_tratta==='ritorno' && typeof snapshot.richiesta?.ritorno_evento_confermato==='string' && Date.parse(snapshot.richiesta.ritorno_evento_confermato)===Date.parse(r.start_datetime) && Date.parse(snapshot.richiesta.partenza)===Date.parse(r.start_datetime), Number.isFinite(Date.parse(snapshot.richiesta?.inizio_evento))?snapshot.richiesta.inizio_evento:null]);
    if (!match.rows.length) return false;
  }
  if (snapshot.livello) {
    if (!livelliAttivi()) return false;
    const live=await rileggiLivello(client,snapshot.livello,r.origine_nodo_territoriale_id,
      r.destinazione_nodo_territoriale_id,event??null,direction);
    if (!live || !['salita','discesa'].every(k=>live[k].verificata &&
        live[k].lat===snapshot[k].lat && live[k].lon===snapshot[k].lon &&
        (!snapshot[k].fermata_id || snapshot[k].fermata_id===live[k].fermata_id))) return false;
    r.risolta=live;
    return true;
  }
  const point = p => ({...p,fermata_id:p.id,da_confermare:false});
  const quote = {tipo:'pop-bus', l1_selezione:true, fermate_catalogo_prenotabili:true,
    evento_id:event,evento_tratta:direction, start_datetime:r.start_datetime,
    origine_nodo_territoriale_id:r.origine_nodo_territoriale_id,
    destinazione_nodo_territoriale_id:r.destinazione_nodo_territoriale_id,
    fermate_pixel_popbus:{salita:point(snapshot.salita),discesa:point(snapshot.discesa)}};
  try {
    const pixel = await validatePixelStops(client,quote,quote);
    return pixel.stato_territoriale==='validato' &&
      String(pixel.origine_fermata_id)===String(r.origine_fermata_id) &&
      String(pixel.destinazione_fermata_id)===String(r.destinazione_fermata_id) &&
      pixel.fermate_catalogo.salita.nome===snapshot.salita.nome &&
      pixel.fermate_catalogo.discesa.nome===snapshot.discesa.nome;
  } catch (e) {
    if (e.status===409) return false;
    throw e;
  }
}

export async function verificaTerritorio(pool,stripe,id) {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    // Wallet locks are acquired before request rows, matching checkout/cancellation.
    const peek=await client.query('SELECT cliente_id,payment_intent_id FROM public.richieste_pop_bus WHERE id=$1',[id]);
    const extended=isExtendedWalletReference(peek.rows[0]?.payment_intent_id);
    const walletOwner=(isPopbusWalletHold(peek.rows[0]?.payment_intent_id)||extended) ? Number(peek.rows[0].cliente_id) : null;
    if(walletOwner!=null)await lockWalletUser(client,walletOwner);
    const {rows}=await client.query(`SELECT r.* FROM public.richieste_pop_bus root
      JOIN public.richieste_pop_bus r ON (root.id=r.id OR root.ar_group_id=r.ar_group_id)
      WHERE root.id=$1 ORDER BY r.id FOR UPDATE OF r`,[id]);
    if (!rows.length || rows.length!==(rows[0].ar_vincolata?2:1) ||
        rows.some(r=>!['parziale','provvisorio'].includes(r.stato_territoriale))) {
      await client.query('ROLLBACK'); return 'ignorata';
    }
    let expire=rows.some(r=>Date.parse(r.conferma_entro)<=Date.now() || r.stato!=='in_attesa');
    if (!expire) for (const r of rows) {
      if (!await sameStops(client,r)) { await client.query('ROLLBACK'); return 'in_attesa'; }
    }
    const wallet=rows.some(r=>isPopbusWalletHold(r.payment_intent_id));
    if(wallet){
      if(rows.length!==1||walletOwner!==Number(rows[0].cliente_id))throw Error('POPBUS_HOLD_TERRITORIAL_IDENTITY');
      const r=rows[0];
      if(r.territorio_snapshot?.livello!=='L2'||r.evento_id!=null||r.ar_vincolata===true||r.ar_group_id!=null)throw Error('POPBUS_HOLD_SCOPE_INVALID');
      await client.query('SELECT public.popbus_hold_attempt_assert($1)',[r.id]);
      const cancel=await client.query('SELECT EXISTS(SELECT 1 FROM public.popbus_wallet_cancel_queue WHERE richiesta_id=$1) AS requested',[r.id]);
      if(cancel.rows[0]?.requested===true){
        await client.query('ROLLBACK');return 'annullamento_in_attesa';
      }
      if(expire||Date.parse(r.conferma_entro)<=Date.now()){
        const key=await client.query('SELECT idempotency_key FROM public.booking_idempotency WHERE popbus_request_id=$1 AND cliente_id=$2',[r.id,walletOwner]);
        if(key.rowCount!==1)throw Error('POPBUS_HOLD_ATTEMPT_MISSING');
        await closePopbusWalletAttemptTx(client,{userId:walletOwner,key:key.rows[0].idempotency_key,reason:'expiry'});
        await client.query('COMMIT');return 'scaduto';
      }
      const balance=await getWalletBalance(client,walletOwner);
      if(balance.overdrawn)throw Error('POPBUS_HOLD_COVERAGE_INVALID');
    }
    if(extended){
      if(rows.length!==2||rows.some(r=>!isExtendedWalletReference(r.payment_intent_id)||Number(r.cliente_id)!==walletOwner||r.ar_group_id!==rows[0].ar_group_id))throw Error('WALLET_EXTENDED_TERRITORIAL_IDENTITY');
      if(expire){await client.query('ROLLBACK');return 'scadenza_wallet_in_attesa';}
      for(const r of rows)await inspectExtendedPopbusAuthorizationTx(client,r,r.prezzo);
    }
    const intents=[];
    for (const r of rows) {
      if(wallet||extended)continue;
      const pi=await stripe.paymentIntents.retrieve(r.payment_intent_id);
      const cents=Math.round(Number(r.prezzo_massimo_autorizzato)*100);
      if (pi.id!==r.payment_intent_id || pi.metadata?.tipo!=='popbus' ||
          pi.metadata.clienteId!==String(r.cliente_id) || pi.metadata.requestId!==String(r.request_id) ||
          pi.capture_method!=='manual' || pi.currency!=='eur' || pi.amount!==cents ||
          (r.ar_vincolata && (pi.metadata.ar_group_id!==r.ar_group_id || pi.metadata.ar_tratta!==r.ar_tratta))) {
        throw new Error('POPBUS_INTENT_MISMATCH');
      }
      if (pi.status==='canceled') expire=true;
      intents.push(pi);
    }
    expire ||= rows.some(r=>Date.parse(r.conferma_entro)<=Date.now());
    if(wallet&&expire){
      const key=await client.query('SELECT idempotency_key FROM public.booking_idempotency WHERE popbus_request_id=$1 AND cliente_id=$2',[rows[0].id,walletOwner]);
      if(key.rowCount!==1)throw Error('POPBUS_HOLD_ATTEMPT_MISSING');
      await closePopbusWalletAttemptTx(client,{userId:walletOwner,key:key.rows[0].idempotency_key,reason:'expiry'});
      await client.query('COMMIT');return 'scaduto';
    }
    if (expire) {
      for (const pi of intents) if (pi.status!=='canceled') {
        const canceled=await stripe.paymentIntents.cancel(pi.id,{}, {idempotencyKey:'territorio-expire-'+pi.id});
        if (canceled.status!=='canceled') throw new Error('POPBUS_CANCEL_PENDING');
      }
    } else if (intents.some(pi=>pi.status!=='requires_capture'||pi.amount_capturable!==pi.amount)) {
      await client.query('ROLLBACK'); return 'in_autorizzazione';
    }
    if (!expire) for (const r of rows) if (r.risolta) {
      await client.query('UPDATE public.richieste_pop_bus SET origine_fermata_id=$2,destinazione_fermata_id=$3 WHERE id=$1',
        [r.id,r.risolta.salita.fermata_id,r.risolta.discesa.fermata_id]);
    }
    const status=expire?'scaduto':'validato';
    const result=await client.query(`UPDATE public.richieste_pop_bus SET stato_territoriale=$2
      WHERE id=ANY($1::bigint[]) AND ($2='scaduto' OR conferma_entro>clock_timestamp()) RETURNING id`,
      [rows.map(r=>r.id),status]);
    if (result.rows.length!==rows.length) throw new Error('POPBUS_DEADLINE');
    if (!expire && rows.some(r=>r.risolta)) {
      const bad=await client.query('SELECT 1 FROM public.richieste_pop_bus r WHERE id=ANY($1::bigint[]) AND NOT public.popbus_punti_operativi(r)',[rows.map(r=>r.id)]);
      if (bad.rows.length) { await client.query('ROLLBACK'); return 'in_attesa'; }
    }
    if(wallet)await client.query('SELECT public.popbus_hold_attempt_assert($1)',[rows[0].id]);
    await client.query('COMMIT'); return status;
  } catch(e) { await client.query('ROLLBACK'); throw e; }
  finally {client.release();}
}

// Closed/offline flag does not prevent release of an already-created wallet hold.
// No query of new tables until a distinct marker is found; legacy schema remains compatible.
export async function expirePopbusWalletHolds(pool,cursor=0){
  const {rows}=await pool.query(`SELECT id,cliente_id FROM public.richieste_pop_bus
    WHERE payment_intent_id LIKE 'popbus_hold:%' AND stato='in_attesa' AND corsa_id IS NULL AND id>$1 ORDER BY id LIMIT 100`,[cursor]);
  let released=0;
  for(const r of rows){
    try{
      const result=await runTransactionWithRetry(pool,async client=>{
        const found=await client.query(`SELECT b.idempotency_key, r.conferma_entro<=clock_timestamp() AS elapsed,
         EXISTS(SELECT 1 FROM public.popbus_wallet_cancel_queue cq WHERE cq.richiesta_id=r.id) AS cancellation_requested
         FROM public.booking_idempotency b JOIN public.richieste_pop_bus r ON r.id=b.popbus_request_id
         WHERE r.id=$1 AND r.cliente_id=$2 AND r.stato='in_attesa' AND r.corsa_id IS NULL`,[r.id,r.cliente_id]);
        if(found.rowCount!==1)return null;
        const x=found.rows[0];if(!x.elapsed&&!x.cancellation_requested)return null;
        return closePopbusWalletAttemptTx(client,{userId:Number(r.cliente_id),key:x.idempotency_key,reason:x.cancellation_requested?'cancel':'expiry'});
      });
      if(result?.stato==='credito_rilasciato')released++;
    }catch{console.warn('[POPBUS WALLET] Rilascio da riprovare');}
  }
  return {cursor:rows.length===100?rows.at(-1).id:0,released};
}
export function startTerritorio(pool,stripe) {
  let running=false, cursor=0;
  async function tick(){
    if (running) return;
    running=true;
    try {
      const {rows}=await pool.query(`SELECT id FROM public.richieste_pop_bus
        WHERE stato_territoriale IN ('parziale','provvisorio') AND id>$1 ORDER BY id LIMIT 100`,[cursor]);
      for(const row of rows){
        try { await verificaTerritorio(pool,stripe,row.id); }
        catch { console.warn('[POPBUS] Rivalidazione territoriale da riprovare'); }
      }
      cursor=rows.length===100?rows.at(-1).id:0;
    } catch { console.warn('[POPBUS] Verifica territoriale non disponibile'); }
    finally {running=false;}
  }
  void tick();
  return setInterval(tick,60000).unref();
}
