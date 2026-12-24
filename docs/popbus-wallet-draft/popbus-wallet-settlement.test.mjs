import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync,readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { popbusHoldReference } from './popbus-wallet-hold.service.mjs';
import { claimPopbusWalletAttemptTx, completePopbusWalletAttemptTx,closePopbusWalletAttemptTx } from '../../services/payments/popbus-wallet-attempt.service.js';
import { expirePopbusWalletHolds } from '../../services/popbus/v2/territorio.js';
import { inspectPopbusHoldAuthorizationTx,bindPopbusHoldPaymentTx,capturePopbusHoldAtEndTx,inspectPopbusHoldAtEndTx,isPopbusWalletHold } from '../../services/payments/popbus-wallet-settlement.service.js';
import { assertConfirmationOpen } from '../../services/popbus/v2/confirmation-deadline.js';
import { getWalletBalance } from '../../services/payments/wallet-balance.service.js';
import { captureWallet } from '../../services/payments/wallet-capture.service.js';
import { contabilizzaPagamento } from '../../services/payments/contabilizzazione.service.js';

test('settlement development contract in in-memory PG (operational guard simulated explicitly)',async t=>{
  const db=new PGlite();
  const client={query:async(sql,params)=>{const x=await db.query(sql,params);return {...x,command:sql==="COMMIT"?"COMMIT":x.command,rows:x.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v!=null&&['importo_cents','catturato_cents'].includes(k)?String(v):v]))),rowCount:x.rows.length||x.affectedRows||0};},release(){}};
  const q=(s,p)=>client.query(s,p);
  async function tx(fn){await q('BEGIN');try{const result=await fn();await q('SET CONSTRAINTS ALL IMMEDIATE');await q('COMMIT');return result;}catch(e){await q('ROLLBACK');throw e;}}
  const key=randomUUID(), userId=1, body={quote:'l2',prezzo:25,points:['A','B']}, reqId=1;
  let hold,pay;
  async function start(){
    const c=await claimPopbusWalletAttemptTx(client,{userId,key,body});
    const token=c.record.request_id;
    await q(`INSERT INTO richieste_pop_bus(id,cliente_id,request_id,prezzo,prezzo_massimo_autorizzato,payment_intent_id,conferma_entro,stato,stato_territoriale,ar_vincolata,territorio_snapshot)
        VALUES($1,$2,$3,25,35,$4,$5,'in_attesa','provvisorio',false,'{"livello":"L2"}')`,[reqId,userId,token,popbusHoldReference(token),new Date(Date.now()+3600000)]);
    hold=(await completePopbusWalletAttemptTx(client,{userId,key,requestId:reqId,requestToken:token})).hold;
  }
  const bind=(opts={})=>bindPopbusHoldPaymentTx(client,{userId,requestId:reqId,bookingId:10,rideId:10,amountCents:2500,...opts});
  const auth=(opts={})=>inspectPopbusHoldAuthorizationTx(client,{userId,requestId:reqId,amountCents:2500,...opts});
  const noStripe=class{paymentIntents={retrieve(){throw Error('UNEXPECTED_STRIPE')},capture(){throw Error('UNEXPECTED_STRIPE')}}};
  const acceptanceSource=readFileSync(new URL('../../services/popbus/v2/acceptance.js',import.meta.url),'utf8').split('export async function verificaPagamento')[1].split('// Il simbolo non e')[0];
  const verifyRuntime=new Function('assertConfirmationOpen','isPopbusWalletHold','inspectPopbusHoldAuthorizationTx','Stripe','return async function verificaPagamento'+acceptanceSource)(assertConfirmationOpen,isPopbusWalletHold,inspectPopbusHoldAuthorizationTx,noStripe);
  const verify=async()=>verifyRuntime(client,(await q('SELECT * FROM richieste_pop_bus WHERE id=1')).rows[0],25);
  const source=readFileSync(new URL('../../services/corsa/corse.service.js',import.meta.url),'utf8')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*$/gm,'').replace(/export (async )?function /g,(_,a)=>a?'async function ':'function ');
  const noop=()=>{};
  let stripeCaptureCount=0,stripeState='requires_capture',stripeFailOnce=true;
  const mixedStripe=class{paymentIntents={retrieve(ref){assert.equal(ref,'pi_mixed_test');return {id:ref,currency:'eur',amount:2000,amount_capturable:2000,amount_received:stripeState==='succeeded'?2000:0,status:stripeState};},capture(ref,params,options){assert.equal(ref,'pi_mixed_test');assert.equal(params.amount_to_capture,2000);assert.match(options.idempotencyKey,/capture-v1$/);stripeCaptureCount++;stripeState='succeeded';if(stripeFailOnce){stripeFailOnce=false;throw Error('SIMULATED_NETWORK_LOST_AFTER_CARD_CAPTURE');}return {status:'succeeded',amount_received:2000};}}};
  const deps={pool:{connect:async()=>client},Stripe:mixedStripe,inspectPopbusHoldAtEndTx,capturePopbusHoldAtEndTx,contabilizzaPagamento,
    lockCommercialVehicle:async()=>({allowed:true}),removeCorsa:noop,console:{log:noop,error:noop,info:noop},
    getTariffe:()=>{throw Error('UNEXPECTED_PRICING')},calcolaPrezzo:()=>{throw Error('UNEXPECTED_PRICING')}};
  const toggleCorsa=new Function(...Object.keys(deps),source+'\nreturn toggleCorsa;')(...Object.values(deps));
  try{
    await db.exec(`CREATE TABLE utente(id integer PRIMARY KEY,eliminato_il timestamptz,ambiente_operativo text DEFAULT 'test');
      INSERT INTO utente(id,eliminato_il) VALUES(1,null),(2,null);
      CREATE TABLE ar_gruppi(id uuid PRIMARY KEY,cliente_id integer,prezzo_andata_cents integer,prezzo_ritorno_cents integer,andata_tipo text,ritorno_tipo text,payment_intent_andata text,payment_intent_ritorno text,stato text,expires_at timestamptz);
      CREATE TABLE pending(id integer PRIMARY KEY,cliente_id integer,request_id uuid,payment_intent_id text,prezzo numeric,tipo_corsa text,ar_group_id uuid,ar_tratta text,ar_vincolata boolean,corsa_id integer,stato text,expires_at timestamptz);
      CREATE TABLE transazioni_wallet(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,utente_id integer REFERENCES utente(id),importo numeric,tipo text,riferimento_id text);
      INSERT INTO transazioni_wallet(utente_id,importo,tipo) VALUES(1,100,'test_credit'),(2,100,'test_credit');
      CREATE TABLE richieste_pop_bus(id bigint PRIMARY KEY,cliente_id integer REFERENCES utente(id),request_id uuid,prezzo numeric,
         prezzo_massimo_autorizzato numeric,payment_intent_id text,conferma_entro timestamptz,stato text,stato_territoriale text,corsa_id bigint,ar_vincolata boolean,ar_group_id uuid,evento_id bigint,territorio_snapshot jsonb);
      CREATE FUNCTION popbus_punti_operativi(r richieste_pop_bus) RETURNS boolean LANGUAGE sql AS $$ SELECT r.stato_territoriale='validato' $$;
      CREATE TABLE corse(id integer PRIMARY KEY,tipo_corsa text,stato text);
      CREATE TABLE prenotazioni(id integer PRIMARY KEY,cliente_id integer,corsa_id integer REFERENCES corse(id),prezzo_totale numeric,ar_group_id uuid,ar_tratta text);
      CREATE TABLE pagamenti(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,prenotazione_id integer REFERENCES prenotazioni(id),
        corsa_id integer REFERENCES corse(id),importo numeric,stato text,tipo_corsa text,currency text,stripe_payment_intent text,
        commissione numeric,guadagno_autista numeric,updated_at timestamptz);
      INSERT INTO corse VALUES(10,'riempimento','prenotabile'),(11,'riempimento','prenotabile');
      INSERT INTO prenotazioni VALUES(10,1,10,25,null,null),(11,2,11,25,null,null);
      ALTER TABLE corse ADD COLUMN veicolo_id integer DEFAULT 1;
      ALTER TABLE corse ADD COLUMN prezzo_fisso numeric;
      ALTER TABLE corse ADD COLUMN prenotazione_origine_id integer;
      ALTER TABLE prenotazioni ADD COLUMN prezzo_riempimento_concordato boolean DEFAULT true;
      ALTER TABLE prenotazioni ADD COLUMN posti_richiesti integer DEFAULT 1;
      ALTER TABLE prenotazioni ADD COLUMN start_offset integer DEFAULT 0;
      ALTER TABLE prenotazioni ADD COLUMN end_offset integer DEFAULT 1000;
      ALTER TABLE prenotazioni ADD COLUMN km_utente numeric DEFAULT 1;
      CREATE TABLE veicolo(id integer PRIMARY KEY,driver_id integer);
      INSERT INTO veicolo VALUES(1,8);
      CREATE TABLE assegnazioni_conducenti(id integer PRIMARY KEY,stato text,conducente_id int,operatore_id int,veicolo_id int,corsa_id int,attivazione_id int,modalita text,aggiornata_il timestamptz);
      INSERT INTO assegnazioni_conducenti VALUES(1,'assegnata',8,8,1,10,null,'titolare',now());
      CREATE TABLE popbus_attivazioni(id integer,corsa_id integer,veicolo_id integer,autista_id integer);
      CREATE TABLE popbus_attivazione_richieste(richiesta_id bigint,attiva boolean);
      CREATE TABLE conducenti_operatori(operatore_id integer,conducente_id integer,stato text);
      `);
    for(const n of readdirSync(new URL('../../migrations/',import.meta.url)).filter(n=>/^(11[3-9]|12[0-9]|13[0-2])_.*\.sql$/.test(n)).sort()) { try { await db.exec(readFileSync(new URL('../../migrations/'+n,import.meta.url),'utf8')); } catch(e) { throw new Error('Migration '+n+': '+e.message,{cause:e}); }}
    for(const n of ['133_popbus_wallet_hold','134_popbus_wallet_attempt','135_popbus_wallet_settlement','136_popbus_wallet_cancel_queue'])await db.exec(readFileSync(new URL('../../migrations/'+n+'.sql',import.meta.url),'utf8'));
    await t.test('provisional request hold reserves without debit',async()=>{await tx(start);assert.equal((await getWalletBalance(client,userId)).balanceCents,10000);});
    await t.test('territorial guard refuses premature formation/conversion',async()=>{
      await assert.rejects(tx(()=>auth()),/AUTHORIZATION_INVALID/);
      await assert.rejects(tx(()=>verify()),/AUTHORIZATION_INVALID/);
      await assert.rejects(tx(()=>q("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=1")),/TERRITORIAL_NOT_VALID/);
      await assert.rejects(tx(()=>bind()),/AUTHORIZATION_INVALID/);
    });
    await t.test('verified promotion supports authorization but no debit',async()=>{
      await tx(()=>q("UPDATE richieste_pop_bus SET stato_territoriale='validato' WHERE id=1"));
      assert.equal((await tx(()=>auth())).authorizedCents,3500);
      assert.equal(await tx(()=>verify()),'autorizzazione');
      assert.equal((await getWalletBalance(client,userId)).balanceCents,10000);
    });
    await t.test('changed amount or booking owner rejected',async()=>{
      await assert.rejects(tx(()=>bind({amountCents:3501})),/AMOUNT_MISMATCH/);
      await assert.rejects(tx(()=>bind({bookingId:11,rideId:11})),/BOOKING_BINDING_MISMATCH/);
    });
    await t.test('formation/acceptance binds payment without debit or Stripe reference',async()=>{
      await tx(()=>q("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=1"));
      pay=await tx(()=>bind());assert.equal(pay.stato,'autorizzazione');assert.equal(pay.stripe_payment_intent,null);
      assert.equal((await getWalletBalance(client,userId)).balanceCents,10000);
      assert.equal((await getWalletBalance(client,userId)).availableCents,6500);
    });
    await t.test('post-conversion cancellation is blocked; reserved funds are unchanged',async()=>{
      await assert.rejects(tx(()=>closePopbusWalletAttemptTx(client,{userId,key,reason:'cancel'})),/CONFIRMED_CANCELLATION_REQUIRES_COMMERCIAL_FLOW/);
      assert.equal((await getWalletBalance(client,userId)).reservedCents,3500);
    });
    await t.test('blocked direct capture before end of ride, including generic primitive',async()=>{
      await assert.rejects(tx(()=>capturePopbusHoldAtEndTx(client,{paymentId:pay.id,rideId:10})),/SETTLEMENT_INVALID/);
      await assert.rejects(tx(()=>captureWallet(client,{userId,reservationId:hold.reservation_id,amountCents:2500})),/CAPTURE_NOT_DUE/);
    });
    await t.test('cannot mark paid or completed independently of capture',async()=>{
      await assert.rejects(tx(()=>q("UPDATE pagamenti SET stato='pagato' WHERE id=$1",[pay.id])),/CAPTURE_NOT_DUE/);
      await assert.rejects(tx(()=>q("UPDATE corse SET stato='completata' WHERE id=10")),/FINAL_CAPTURE_REQUIRED/);
    });
    await t.test('duplicate or mutable payment rejected',async()=>{
      await assert.rejects(tx(()=>q("INSERT INTO pagamenti(prenotazione_id,corsa_id,importo,stato,tipo_corsa,currency,stripe_payment_intent) VALUES(10,10,25,'autorizzazione','riempimento','eur','pi_fake')")),/DUPLICATE_PAYMENT/);
      await assert.rejects(tx(()=>q("UPDATE pagamenti SET importo=24 WHERE id=$1",[pay.id])),/IDENTITY_IMMUTABLE/);
    });
    await t.test('mixed card+wallet end: card succeeds but reply lost, local rollback then exact reconciliation',async()=>{
      await tx(async()=>{await q('INSERT INTO prenotazioni(id,cliente_id,corsa_id,prezzo_totale,prezzo_riempimento_concordato) VALUES(12,2,10,20,true)');await q("INSERT INTO pagamenti(prenotazione_id,corsa_id,importo,stato,tipo_corsa,currency,stripe_payment_intent) VALUES(12,10,20,'autorizzazione','riempimento','eur','pi_mixed_test')");});
      await assert.rejects(toggleCorsa(10,'start',2),/non autorizzato|assegnazione/i);
      assert.equal((await toggleCorsa(10,'start',8)).stato,'in_corso');
      assert.equal((await getWalletBalance(client,userId)).balanceCents,10000);
      await assert.rejects(toggleCorsa(10,'end',2),/non autorizzato|assegnazione/i);
      await assert.rejects(toggleCorsa(10,'end',8),/SIMULATED_NETWORK_LOST_AFTER_CARD_CAPTURE/);
      assert.equal((await getWalletBalance(client,userId)).balanceCents,10000);assert.equal((await getWalletBalance(client,userId)).reservedCents,3500);
      assert.equal((await toggleCorsa(10,'end',8)).stato,'completata');
      assert.equal(stripeCaptureCount,1);const card=(await q("SELECT * FROM pagamenti WHERE stripe_payment_intent='pi_mixed_test'")).rows[0];assert.equal(card.stato,'pagato');assert.equal(Number(card.commissione),3);
      assert.equal((await q('SELECT stato FROM assegnazioni_conducenti WHERE id=1')).rows[0].stato,'completata');
      const balance=await getWalletBalance(client,userId);assert.equal(balance.balanceCents,7500);assert.equal(balance.reservedCents,0);
      const p=(await q('SELECT * FROM pagamenti WHERE id=$1',[pay.id])).rows[0];assert.equal(p.stato,'pagato');assert.equal(Number(p.commissione),3.75);assert.equal(Number(p.guadagno_autista),21.25);
    });
    await t.test('capture replay does not debit twice',async()=>{
      const again=await tx(()=>capturePopbusHoldAtEndTx(client,{paymentId:pay.id,rideId:10}));assert.equal(again.alreadyCaptured,true);
      assert.equal((await getWalletBalance(client,userId)).balanceCents,7500);
      assert.equal(Number((await q("SELECT count(*) n FROM transazioni_wallet WHERE tipo='CATTURA_RISERVA'")).rows[0].n),1);
    });
    async function additional(id,k,deadline){
      await tx(async()=>{
        const c=await claimPopbusWalletAttemptTx(client,{userId,key:k,body:{...body,id}});
        const token=c.record.request_id;
        await q(`INSERT INTO richieste_pop_bus(id,cliente_id,request_id,prezzo,prezzo_massimo_autorizzato,payment_intent_id,conferma_entro,stato,stato_territoriale,ar_vincolata,territorio_snapshot)
          VALUES($1,$2,$3,10,10,$4,$5,'in_attesa','validato',false,'{"livello":"L2"}')`,[id,userId,token,popbusHoldReference(token),deadline]);
        await completePopbusWalletAttemptTx(client,{userId,key:k,requestId:id,requestToken:token});
      });
    }
    const pool={query:client.query,connect:async()=>client};
    await t.test('cancellation of offered request is durable and blocks acceptance until offer clears',async()=>{
      const k=randomUUID();
      await additional(2,k,new Date(Date.now()+3600000));
      await tx(async()=>{await q("UPDATE richieste_pop_bus SET stato='in_lavorazione' WHERE id=2");await q('INSERT INTO popbus_attivazione_richieste VALUES(2,true)');});
      const requested=await tx(()=>closePopbusWalletAttemptTx(client,{userId,key:k,reason:'cancel'}));
      assert.equal(requested.stato,'annullamento_in_attesa');assert.equal(requested.creditoRiservato,true);
      assert.equal((await getWalletBalance(client,userId)).reservedCents,1000);
      await assert.rejects(tx(()=>inspectPopbusHoldAuthorizationTx(client,{userId,requestId:2,amountCents:1000})),/AUTHORIZATION_INVALID/);
      await assert.rejects(tx(()=>q("UPDATE richieste_pop_bus SET stato='convertita',corsa_id=11 WHERE id=2")),/CANCELLATION_PENDING/);
      assert.equal((await expirePopbusWalletHolds(pool)).released,0);
      await tx(async()=>{await q('UPDATE popbus_attivazione_richieste SET attiva=false WHERE richiesta_id=2');await q("UPDATE richieste_pop_bus SET stato='in_attesa' WHERE id=2");});
      assert.equal((await expirePopbusWalletHolds(pool)).released,1);
      assert.equal((await getWalletBalance(client,userId)).reservedCents,0);
      assert.equal((await q('SELECT stato FROM richieste_pop_bus WHERE id=2')).rows[0].stato,'annullata');
    });
    await t.test('expired verified request is swept and releases reserved balance',async()=>{
      const k=randomUUID();
      await additional(3,k,new Date(Date.now()+3000));
      assert.equal((await getWalletBalance(client,userId)).reservedCents,1000);
      await new Promise(resolve=>setTimeout(resolve,3400));
      assert.equal((await expirePopbusWalletHolds(pool)).released,1);
      assert.equal((await getWalletBalance(client,userId)).reservedCents,0);
      assert.equal((await q('SELECT stato FROM richieste_pop_bus WHERE id=3')).rows[0].stato,'scaduta');
      assert.equal((await getWalletBalance(client,userId)).balanceCents,7500);
    });
  }finally{await db.close();}
});
