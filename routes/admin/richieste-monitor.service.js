import Stripe from 'stripe';

const LIMIT = 500;
const STRIPE_LIMIT = 150;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const PI = /^pi_[A-Za-z0-9_]+$/;
const cents = v => { const n = Number(v); return v != null && Number.isSafeInteger(n) && n >= 0 ? n : null; };
const date = v => { const n = Date.parse(v); return Number.isFinite(n) ? new Date(n).toISOString() : null; };
const unknown = (metodo = null) => ({ metodo, stato: 'da_verificare', autorizzato: null, incassato: null, residuo: null, scadenza: null });
const info = (metodo, stato, autorizzato, incassato, residuo, scadenza = null) => ({metodo,stato,autorizzato,incassato,residuo,scadenza});

export function stripeState(pi, now = Date.now()) {
  if (!pi || pi.currency !== 'eur') return unknown('Stripe');
  const amount = cents(pi.amount), received = cents(pi.amount_received), capturable = cents(pi.amount_capturable);
  if (amount === null || received === null || capturable === null || received + capturable > amount) return unknown('Stripe');
  const raw = pi.latest_charge?.payment_method_details?.card?.capture_before;
  const expires = typeof raw === 'number' && raw > 0 ? new Date(raw * 1000).toISOString() : null;
  if (pi.status === 'requires_capture' && capturable > 0) {
    if (expires && Date.parse(expires) <= now) return unknown('Stripe');
    return info('Stripe','preautorizzato',received + capturable,received,capturable,expires);
  }
  if (pi.status === 'succeeded') {
    const refunded=cents(pi.latest_charge?.amount_refunded);
    return info('Stripe',refunded===received&&received>0?'rimborsato':refunded>0?'rimborso_parziale':'incassato',null,received,0);
  }
  if (pi.status === 'canceled') return info('Stripe','annullato',null,received,0);
  if (pi.status === 'requires_payment_method' || pi.status === 'requires_action' || pi.status === 'requires_confirmation' || pi.status === 'processing') return info('Stripe','in_attesa',null,received,0);
  return unknown('Stripe');
}

export function walletState(row, now = Date.now()) {
  if (row.wallet_id) {
    const total = cents(row.wallet_amount), paid = cents(row.wallet_paid), expires = date(row.wallet_expires);
    if (total === null || paid === null || paid > total) return unknown('Wallet');
    if (row.wallet_status === 'riservata') {
      if (paid !== 0 || (expires && Date.parse(expires) <= now)) return unknown('Wallet');
      return info('Wallet','preautorizzato',total,0,total,expires);
    }
    if (row.wallet_status === 'catturata') return info('Wallet','incassato',total,paid,0);
    if (row.wallet_status === 'rilasciata' || row.wallet_status === 'scaduta') return info('Wallet',row.wallet_status === 'scaduta'?'scaduto':'rilasciato',total,0,0);
    return unknown('Wallet');
  }
  if (row.ref?.startsWith('wallet_') && UUID.test(row.ref.slice(7)) && row.ref.slice(7).toLowerCase() === String(row.request_id).toLowerCase()) {
    const paid = cents(row.ledger_debit), refunded = cents(row.ledger_refund);
    if (Number(row.ledger_debits) !== 1 || Number(row.ledger_refunds) > 1 || Number(row.ledger_invalid) !== 0 || paid === null || paid <= 0 || refunded === null || refunded > paid) return unknown('Wallet');
    return info('Wallet',refunded === paid?'rimborsato':refunded > 0?'rimborso_parziale':'incassato',null,paid,0);
  }
  return unknown('Wallet');
}

// The two request tables contain references, not proof of a card authorization.
// The read-only snapshot joins wallet reservations by their validated owners and
// obtains Stripe status directly from the configured account (never captures).
const SQL = `WITH requests AS (
 SELECT 'private'::text AS tipo,id,cliente_id,request_id::text,ar_group_id,payment_intent_id AS ref,created_at
 FROM public.pending WHERE LOWER(tipo_corsa) IN ('privata','privato','private')
 UNION ALL
 SELECT 'popbus',id,cliente_id,request_id::text,ar_group_id,payment_intent_id,created_at
 FROM public.richieste_pop_bus
), recent AS (
 SELECT *,COUNT(*) OVER() AS total FROM requests ORDER BY created_at DESC NULLS LAST,tipo,id DESC LIMIT $1
)
SELECT r.*, a.metodo AS ar_method,a.stripe_payment_intent AS ar_pi,
 v.id AS wallet_id,v.stato AS wallet_status,v.importo_cents AS wallet_amount,
 v.catturato_cents AS wallet_paid,v.expires_at AS wallet_expires,
 l.debits AS ledger_debits,l.refunds AS ledger_refunds,l.invalid AS ledger_invalid,l.debit AS ledger_debit,l.refund AS ledger_refund
FROM recent r
LEFT JOIN public.ar_pagamenti a ON a.ar_group_id=r.ar_group_id AND a.cliente_id=r.cliente_id
LEFT JOIN public.popbus_wallet_hold h ON r.tipo='popbus' AND h.richiesta_id=r.id AND h.cliente_id=r.cliente_id AND r.ref='popbus_hold:'||h.request_token::text
LEFT JOIN public.wallet_extended_legs el ON ((r.tipo='private' AND el.pending_id=r.id) OR (r.tipo='popbus' AND el.popbus_id=r.id)) AND r.ref='wext:'||el.request_token::text
LEFT JOIN public.wallet_checkout_extended w ON w.id=el.checkout_id AND w.cliente_id=r.cliente_id AND w.operativa IS TRUE AND w.ambiente_checkout='LIVE'
LEFT JOIN public.wallet_riserve v ON v.id=COALESCE(a.wallet_reservation_id,h.reservation_id,w.riserva_id) AND v.utente_id=r.cliente_id
LEFT JOIN LATERAL (
 SELECT COUNT(*) FILTER(WHERE tipo='pagamento_corsa') AS debits,
 COUNT(*) FILTER(WHERE tipo='RIMBORSO_CORSA') AS refunds,
 COUNT(*) FILTER(WHERE utente_id IS DISTINCT FROM r.cliente_id OR importo IS NULL OR (tipo='pagamento_corsa' AND importo>=0) OR (tipo='RIMBORSO_CORSA' AND importo<=0)) AS invalid,
 COALESCE(SUM(-importo*100) FILTER(WHERE tipo='pagamento_corsa'),0) AS debit,
 COALESCE(SUM(importo*100) FILTER(WHERE tipo='RIMBORSO_CORSA'),0) AS refund
 FROM public.transazioni_wallet WHERE r.ref='wallet_'||r.request_id::text AND riferimento_id=r.request_id::text AND tipo IN ('pagamento_corsa','RIMBORSO_CORSA')
) l ON TRUE`;

function identity(row) {
  if (row.wallet_id) return {key:'wallet:'+row.wallet_id,method:'Wallet'};
  if (row.ar_method === 'wallet') return {key:'unknown:ar:'+row.ar_group_id,method:'Wallet'};
  const pi = row.ar_pi || row.ref;
  if (PI.test(pi || '')) {
    if (PI.test(row.ref || '') && row.ar_pi && row.ref !== row.ar_pi) return {key:'conflict:'+row.tipo+':'+row.id,method:'Stripe'};
    return {key:'stripe:'+pi,method:'Stripe',pi};
  }
  if (row.ref?.startsWith('wallet_') && UUID.test(row.ref.slice(7))) return {key:'ledger:'+row.ref.slice(7),method:'Wallet'};
  return {key:'unknown:'+row.tipo+':'+row.id,method:row.ar_method==='stripe'?'Stripe': /^(wallet_|wext:|popbus_hold:)/.test(row.ref || '')?'Wallet':null};
}

export function summarize(payments, now = Date.now()) {
  const result={attive:0,residuo:0,in_scadenza:0,residuo_in_scadenza:0,da_verificare:0};
  for (const p of payments) {
    if (p.stato==='da_verificare') result.da_verificare++;
    if (p.stato!=='preautorizzato') continue;
    result.attive++; result.residuo+=p.residuo;
    if (p.scadenza && Date.parse(p.scadenza)>now && Date.parse(p.scadenza)<=now+86400000) {result.in_scadenza++; result.residuo_in_scadenza+=p.residuo;}
  }
  return result;
}

let cached = null, loading = null;
export async function collectPayments(pool, {stripe = undefined, now = Date.now()} = {}) {
  const {rows} = await pool.query(SQL,[LIMIT]);
  const group = new Map();
  for(const row of rows) {
    const id=identity(row); let g=group.get(id.key);
    if(!g) {g={...id,rows:[],owners:new Set()};group.set(id.key,g);}
    g.rows.push(row);g.owners.add(String(row.cliente_id));
  }
  if(stripe===undefined) stripe=process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY,{timeout:3500,maxNetworkRetries:0}) : null;
  const items=[...group.values()];
  const stripeGroups=items.filter(g=>g.pi&&g.owners.size===1);
  const jobs=stripeGroups.slice(0,STRIPE_LIMIT); let index=0;
  const deadline=Date.now()+14000;
  await Promise.all(Array.from({length:8},async()=>{
    while(stripe&&index<jobs.length&&Date.now()<deadline) {
      const g=jobs[index++];
      try {g.result=stripeState(await stripe.paymentIntents.retrieve(g.pi,{expand:['latest_charge']}),now);} catch {g.result=unknown('Stripe');}
    }
  }));
  const entries={private:{},popbus:{}};
  const values=[];
  for(const g of items) {
    let p=unknown(g.method);
    if(g.owners.size===1) {
      if(g.pi) p=g.result||p;
      else if(g.method==='Wallet'&&!g.key.startsWith('unknown:')) p=walletState(g.rows[0],now);
      else if(!g.rows[0].ref&&!g.rows[0].ar_group_id) p=info(null,'nessun_pagamento',null,null,null);
    }
    values.push(p);
    for(const row of g.rows) entries[row.tipo][String(row.id)]={...p,condiviso:g.rows.length>1};
  }
  return {checked_at:new Date().toISOString(),rows_total:Number(rows[0]?.total||0),rows_scanned:rows.length,stripe_non_verificati:stripeGroups.filter(g=>!g.result||g.result.stato==='da_verificare').length,summary:summarize(values,now),entries};
}

export async function monitorPayments(pool) {
  if(cached && Date.now()-Date.parse(cached.checked_at)<60000) return cached;
  if(!loading) loading=collectPayments(pool).then(x=>(cached=x)).finally(()=>{loading=null;});
  return loading;
}
