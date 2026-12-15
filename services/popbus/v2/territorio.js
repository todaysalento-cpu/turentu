import { rileggiLivello, livelliAttivi } from '../../search/popbus-livelli.js';
import { dynamicL1 } from '../../search/popbus-l1.js';
import { validatePixelStops } from '../../pixel/pixel.validation.service.js';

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
      (CASE WHEN $3='ritorno' THEN e.data_fine + interval '30 minutes' <= $4 ELSE e.data_inizio > $4 END)
      FOR SHARE OF n,e`,[event,node,direction,r.start_datetime]);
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
    const intents=[];
    for (const r of rows) {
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
    await client.query('COMMIT'); return status;
  } catch(e) { await client.query('ROLLBACK'); throw e; }
  finally {client.release();}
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
