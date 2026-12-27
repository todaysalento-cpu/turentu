import { verificaDomanda } from '../services/search/domanda.mjs';
import {operationalMode,liveCheckoutEnabled,liveScopes} from '../services/payments/wallet-extended-mode.service.js';
import {walletExtendedTestEnabled,prepareExtendedWallet,extendedWalletStatus} from '../services/payments/wallet-checkout-extended.service.js';

import {
  lockCommercialAccountTx
} from '../services/auth/active-account-lock.service.js';

// ACTIVE_ACCOUNT_FINANCIAL_LOCK_V1


import {
  cancelBookingAttemptTx
} from '../services/payments/booking-attempt-cancellation.service.js';


import {
  inspectBookingPaymentStatus
} from '../services/payments/booking-payment-status.service.js';

import { getWalletBalance, lockWalletUser } from '../services/payments/wallet-balance.service.js';
import {
  validateBookingIdempotencyKey,
  claimBookingIdempotencyTx,
  completeWalletBookingTx
} from '../services/payments/booking-idempotency.service.js';
import { assertCommercialBooking } from '../services/production-guard/booking-guard.service.js';
import { cercaSlotUltra } from '../services/search/search.service.js';
import { catalogoBookingEnabled, isCatalogoSlot } from '../services/search/search-catalogo-territoriale.service.js';
import {assertLaunchEnabled,requireLaunch,launchEnabled} from '../services/production-guard/commercial-launch.service.js';
import express from 'express';
import Stripe from 'stripe';
import { authMiddleware } from '../middleware/auth.js';
import { pool } from '../db/db.js';
import { v4 as uuidv4 } from 'uuid';
import { upsertPrenotazione } from '../services/search/search.cache.js';
import { notifyUser } from '../services/notifications/notification.service.js';
import { driverRequestCopy, clientRequestCreatedCopy } from '../services/notifications/ride-notification-copy.js';
import { isPopbusSlot, validatePixelStops } from '../services/pixel/pixel.validation.service.js'; 

import { resolveConfirmationDeadline } from '../services/popbus/v2/confirmation-deadline.js';
import { popbusWalletReady,isL2WalletQuote } from '../services/payments/popbus-wallet-rollout.js';
import { claimPopbusWalletAttemptTx,completePopbusWalletAttemptTx,inspectPopbusWalletAttempt,closePopbusWalletAttemptTx } from '../services/payments/popbus-wallet-attempt.service.js';
import { popbusHoldReference } from '../services/payments/popbus-wallet-hold.service.js';

const router = express.Router();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2022-11-15' });
const sanitizedRequestedType = type => (type === 'condivisa' || type === 'riempimento') ? type : 'privata';
async function isPopbusWalletAttempt(client,userId,key){
  const validKey=validateBookingIdempotencyKey(key);
  const x=await client.query('SELECT payment_method FROM public.booking_idempotency WHERE cliente_id=$1 AND idempotency_key=$2',[userId,validKey]);
  return x.rowCount===1&&x.rows[0].payment_method==='wallet_popbus';
}

// Punti desiderati: non sostituiscono mai le coordinate usate per il ricalcolo della quotazione.
function puntoDesiderato(raw, fallback, nome) {
  const punto = raw ?? fallback;
  const lat = Number(punto?.lat);
  const lon = Number(punto?.lon);
  if (!punto || punto.lat == null || punto.lon == null ||
      !Number.isFinite(lat) || !Number.isFinite(lon) ||
      Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) {
    throw Object.assign(new Error(`Coordinate ${nome} non valide`), { status: 400 });
  }
  const indirizzo = typeof punto.address === 'string' ? punto.address.trim() :
    typeof punto.indirizzo === 'string' ? punto.indirizzo.trim() : '';
  if (indirizzo.length > 500) {
    throw Object.assign(new Error(`Indirizzo ${nome} troppo lungo`), { status: 400 });
  }
  return { lat, lon, indirizzo };
}



// ======================= ROUTE =======================

// BOOKING_PAYMENT_STATUS_API_V1

router.get(
  '/payment-status/:idempotencyKey',
  authMiddleware,
  async (req,res) => {

    res.set('Cache-Control','no-store');

    let client;

    try {

      client = await pool.connect();

      const userId=req.user.id,key=req.params.idempotencyKey;
      const result=await isPopbusWalletAttempt(client,userId,key)
        ? await inspectPopbusWalletAttempt(client,{userId,key})
        : await inspectBookingPaymentStatus(client,{userId,key});
      if(!result)throw Error('BOOKING_STATUS_RECONCILIATION_REQUIRED');

      return res.json(result);

    } catch(error) {

      if(error.code === 'BOOKING_IDEMPOTENCY_KEY_INVALID') {
        return res.status(400).json({
          code:error.code,
          error:'Riferimento pagamento non valido'
        });
      }

      console.error(
        '[BOOKING PAYMENT STATUS]',
        error.code || error.message
      );

      res.set('Retry-After','5');

      return res.status(503).json({
        code:'BOOKING_STATUS_UNAVAILABLE',
        error:'Verifica temporaneamente non disponibile'
      });

    } finally {
      if(client) client.release();
    }
  }
);


// BOOKING_CANCELLATION_API_V1

router.post(
  '/payment-attempt/:idempotencyKey/cancel',
  authMiddleware,
  async(req,res)=>{

    res.set('Cache-Control','no-store');

    let client;
    let transaction=false;
    let discard=false;
    let commitStarted=false;

    try{

      const key = validateBookingIdempotencyKey(
        req.params.idempotencyKey
      );

      client = await pool.connect();

      await client.query(
        'BEGIN ISOLATION LEVEL READ COMMITTED'
      );

      transaction=true;

      await client.query(
        "SET LOCAL lock_timeout='3000ms'"
      );

      await client.query(
        "SET LOCAL statement_timeout='10000ms'"
      );

      // Serialize method lookup with new/legacy checkout before deciding how to close.
      await lockWalletUser(client,req.user.id);
      const result=await isPopbusWalletAttempt(client,req.user.id,key)
        ? await closePopbusWalletAttemptTx(client,{userId:req.user.id,key,reason:'cancel'})
        : await cancelBookingAttemptTx(client,{userId:req.user.id,key});

      commitStarted=true;

      const committed = await client.query('COMMIT');

      transaction=false;

      if(committed.command !== 'COMMIT'){
        throw new Error(
          'BOOKING_CANCELLATION_COMMIT_UNCERTAIN'
        );
      }

      return res.json(result);

    }catch(error){

      if(client && transaction){

        try{
          await client.query('ROLLBACK');
          transaction=false;
        }catch{
          discard=true;
        }
      }

      if(commitStarted){

        res.set('Retry-After','5');

        return res.status(503).json({
          code:'BOOKING_CANCELLATION_COMMIT_UNCERTAIN',
          error:'Verificare nuovamente lo stato'
        });
      }

      if(error.code === 'BOOKING_IDEMPOTENCY_KEY_INVALID'){

        return res.status(400).json({
          code:error.code,
          error:'Riferimento pagamento non valido'
        });
      }

      if(error.code === 'BOOKING_CUSTOMER_NOT_FOUND'){

        return res.status(404).json({
          code:error.code,
          error:'Cliente non disponibile'
        });
      }

      if(error.code === 'POPBUS_CONFIRMED_CANCELLATION_REQUIRES_COMMERCIAL_FLOW'){
        return res.status(409).json({code:error.code,error:'La corsa PopBus e gia confermata. La chiusura del tentativo non annulla la prenotazione; il credito resta riservato.'});
      }

      if(
        ['55P03','40P01','40001','POPBUS_HOLD_OFFER_BUSY'].includes(error.code)
      ){

        res.set('Retry-After','5');

        return res.status(503).json({
          code:'BOOKING_CANCELLATION_RETRY',
          error:'Pagamento in elaborazione. Riprovare.'
        });
      }

      console.error(
        '[BOOKING ATTEMPT CANCELLATION]',
        error.code || error.message
      );

      return res.status(503).json({
        code:'BOOKING_CANCELLATION_UNAVAILABLE',
        error:'Chiusura non verificata'
      });

    }finally{

      if(client){
        client.release(discard);
      }
    }
  }
);

router.post('/payment-intent', authMiddleware, async (req, res) => {
  const client = await pool.connect();
  let requestId = uuidv4();
  const expiresAt = new Date(Date.now() + 30 * 60000).toISOString(); 


  let paymentIntent=null;
  let transaction=false;
  let committed=false;
  let walletKey=null;
  let walletRequest=false;
  let walletPopbus=false;
  let commitStarted=false;
  let discardClient=false;

  try {
    const { type, prezzo, slots, usaWallet, searchOrigine, searchDestinazione } = req.body;

    // PRODUCTION_BOOKING_IDEMPOTENCY_V1

    if(
      usaWallet !== undefined &&
      typeof usaWallet !== 'boolean'
    ) {
      throw Object.assign(
        new Error('Metodo pagamento non valido'),
        {status:400,code:'BOOKING_PAYMENT_METHOD_INVALID'}
      );
    }

    walletRequest = usaWallet === true;
    walletPopbus = walletRequest && String(slots?.[0]?.id ?? "").startsWith("virtual_pop_catalogo_");
    if(walletPopbus && !popbusWalletReady()) throw Object.assign(new Error("Wallet non disponibile per questo servizio"),{status:409,code:"WALLET_SERVICE_UNSUPPORTED"});

    if(!walletRequest){
      assertLaunchEnabled('STRIPE_BOOKING_ENABLED');
    }

    if(walletRequest) {

      walletKey = validateBookingIdempotencyKey(
        req.get('Idempotency-Key')
      );

      await client.query(
        'BEGIN ISOLATION LEVEL READ COMMITTED'
      );

      transaction=true;

      await client.query(
        "SET LOCAL lock_timeout='5000ms'"
      );

      await client.query(
        "SET LOCAL statement_timeout='15000ms'"
      );

      // Mantiene l'ordine dei lock sull'intestatario.
      await lockWalletUser(client,req.user.id);

      const cancelledAttempt = await client.query(
        `SELECT 1
          FROM public.booking_attempt_cancellations
          WHERE cliente_id=$1
            AND idempotency_key=$2::uuid`,
        [req.user.id,walletKey]
      );

      if(cancelledAttempt.rowCount){

        throw Object.assign(
          new Error('Tentativo definitivamente annullato'),
          {
            status:409,
            code:'BOOKING_IDEMPOTENCY_CANCELLED'
          }
        );
      }

      if(walletPopbus) {
        const claim=await claimPopbusWalletAttemptTx(client,{userId:req.user.id,key:walletKey,body:req.body});
        requestId=claim.record.request_id;
        if(!claim.replay){
          assertLaunchEnabled('WALLET_BOOKING_ENABLED');
          assertLaunchEnabled('POPBUS_BOOKING_ENABLED');
        } else {
          const status=await inspectPopbusWalletAttempt(client,{userId:req.user.id,key:walletKey});
          if(!status||status.stato!=='credito_riservato') return res.status(409).json({error:'La richiesta originale non e piu attiva',code:'BOOKING_IDEMPOTENCY_REQUEST_CLOSED'});
          const previous=await client.query('SELECT * FROM public.richieste_pop_bus WHERE id=$1 AND cliente_id=$2 AND request_id=$3',
            [claim.record.popbus_request_id,req.user.id,requestId]);
          if(previous.rowCount!==1)throw Error('POPBUS_ATTEMPT_RECONCILIATION_REQUIRED');
          commitStarted=true;
          const replayCommit=await client.query('COMMIT');
          if(replayCommit.command!=='COMMIT')throw Error('BOOKING_COMMIT_REJECTED');
          committed=true; transaction=false;
          return res.json({importoAutorizzato:status.importoRiservato,creditoRiservato:true,pagatoConWallet:false,clientSecret:null,
            pending:previous.rows,requestId,idempotentReplay:true,confermata:false});
        }
      } else {
      const claim = await claimBookingIdempotencyTx(
        client,{
          userId:req.user.id,
          key:walletKey,
          body:req.body,
          method:'wallet'
        }
      );

      requestId = claim.record.request_id;

      if(claim.replay) {

        const record = claim.record;

        const previous = await client.query(
          `SELECT *
            FROM public.pending
            WHERE id=$1
              AND cliente_id=$2
              AND request_id=$3::uuid
              AND payment_intent_id=$4`,
          [
            record.pending_id,
            req.user.id,
            record.request_id,
            record.payment_intent_id
          ]
        );

        if(previous.rowCount !== 1) {
          throw Object.assign(
            new Error('Richiesta da riconciliare'),
            {
              status:409,
              code:'BOOKING_IDEMPOTENCY_RECONCILIATION_REQUIRED'
            }
          );
        }

        const pending = previous.rows[0];

        const expired =
          pending.stato === 'pending' &&
          new Date(pending.expires_at).getTime() <= Date.now();

        if(
          expired ||
          !['pending','accettata'].includes(pending.stato)
        ) {
          throw Object.assign(
            new Error('La richiesta originale non e piu attiva'),
            {
              status:409,
              code:'BOOKING_IDEMPOTENCY_REQUEST_CLOSED'
            }
          );
        }

        const amountCents = Number(record.importo_cents);

        if(
          !Number.isSafeInteger(amountCents) ||
          amountCents <= 0
        ) {
          throw Object.assign(
            new Error('Importo da riconciliare'),
            {
              status:409,
              code:'BOOKING_IDEMPOTENCY_RECONCILIATION_REQUIRED'
            }
          );
        }

        commitStarted=true;

        const replayCommit = await client.query('COMMIT');

        if(replayCommit.command !== 'COMMIT') {
          throw new Error('BOOKING_COMMIT_REJECTED');
        }

        committed=true;
        transaction=false;

        return res.json({
          importoAutorizzato:amountCents/100,
          pagatoConWallet:true,
          clientSecret:null,
          pending:[pending],
          requestId,
          idempotentReplay:true
        });
      }
      }
    }


    if (!Number.isFinite(Number(prezzo)) || Number(prezzo) <= 0 || Math.round(Number(prezzo) * 100) < 50) {
      console.warn(`⚠️ [PAYMENT:${requestId}] Prezzo non valido: ${prezzo}`);
      return res.status(400).json({ error: 'Prezzo non valido' });
    }
    if (!Array.isArray(slots) || slots.length !== 1 || !slots[0] || typeof slots[0] !== 'object') {
      console.warn(`⚠️ [PAYMENT:${requestId}] Slots mancanti o non validi`);
      return res.status(400).json({ error: 'Slots mancanti' });
    }

    const selected=slots[0];
    const o=searchOrigine||selected.origine,d=searchDestinazione||selected.destinazione;
    const count=Number(selected.posti_richiesti),when=selected.start_datetime;
    if (!o || !d || ![o.lat, o.lon, d.lat, d.lon].every(v => Number.isFinite(Number(v))) ||
        Math.abs(Number(o.lat)) > 90 || Math.abs(Number(d.lat)) > 90 ||
        Math.abs(Number(o.lon)) > 180 || Math.abs(Number(d.lon)) > 180 ||
        (Number(o.lat) === 0 && Number(o.lon) === 0) || (Number(d.lat) === 0 && Number(d.lon) === 0)) {
      return res.status(400).json({ error: 'Coordinate di ricerca non valide' });
    }
    if(!o||!d||!Number.isInteger(count)||count<=0||!when||!Number.isFinite(new Date(when).getTime())||new Date(when)<=new Date())return res.status(400).json({error:'Coordinate, passeggeri e data futura obbligatori'});
    const eventoId = req.body.evento_id ?? selected.evento_id;
    const verso = req.body.evento_tratta ?? selected.evento_tratta ?? 'andata';
    if (eventoId != null && (!/^[1-9]\d*$/.test(String(eventoId)) || !['andata','ritorno'].includes(verso))) {
      return res.status(400).json({error:'Evento o verso non valido'});
    }
    const fresh=await cercaSlotUltra({coord:o,coordDest:d,posti_richiesti:count,start_datetime:when,
      evento_id:eventoId, evento_tratta:verso, ritorno_evento_confermato:req.body.ritorno_evento_confermato, livelli_v3:req.body.livelli_v3===true, punti_da_confermare:req.body.punti_da_confermare === true}, {
      prenotazioneCatalogo: catalogoBookingEnabled() && isCatalogoSlot(selected.id)
    });
    // La stessa corsa può avere più tratte: l'ID corsa da solo non basta.
    const quotation=fresh.find(x =>
      String(x.id) === String(selected.id) &&
      (x.tipo !== 'condivisa' ||
        (selected.tratta_id != null && String(x.tratta_id) === String(selected.tratta_id)))
    );
    // Il prezzo deve essere quotato dal server: null/undefined/NaN non sono prezzi.
    // Number(null) === 0: non utilizzare conversioni permissive per i pagamenti.
    const primaCondivisa = quotation?.tipo === 'privata' && String(quotation.id).startsWith('priv_') &&
      sanitizedRequestedType(type) === 'condivisa';
    const prezzoQuotato = primaCondivisa
      ? quotation.prezzo_prima_condivisa ?? quotation.prezzo
      : quotation?.prezzo;
    const prezzoQuotatoValido = prezzoQuotato !== null && prezzoQuotato !== undefined &&
      prezzoQuotato !== '' && Number.isFinite(Number(prezzoQuotato)) &&
      Math.round(Number(prezzoQuotato) * 100) >= 50;
    if (!quotation || !prezzoQuotatoValido ||
        Math.round(Number(prezzoQuotato) * 100) !== Math.round(Number(prezzo) * 100)) {
      return res.status(409).json({ error: 'Prezzo/opzione cambiati o quotazione assente: ripetere la ricerca' });
    }

    // POPBUS confermata = corsa reale, non nuova richiesta di formazione.
    // Fail-closed: il percorso Booking diretto non e' ancora implementato.
    // Non creare richieste_pop_bus, pending o PaymentIntent per questa corsa.
    if(isPopbusSlot(quotation)){
      assertLaunchEnabled('POPBUS_BOOKING_ENABLED');
    }

    const popbusConfermata = isPopbusSlot(quotation) &&
      (quotation.tipo_corsa === 'riempimento' || quotation.attivazione_stato === 'confermata' ||
       (quotation.corsa_id != null && !String(quotation.id).startsWith('virtual_pop_')));
    if (popbusConfermata) {
      console.warn(`[POPBUS BOOKING] Corsa confermata non ancora prenotabile: corsa_id=${quotation.corsa_id ?? quotation.id}`);
      return res.status(409).json({
        error: 'POPBUS confermata: prenotazione diretta non ancora abilitata',
        code: 'POPBUS_ACTIVE_BOOKING_NOT_READY'
      });
    }
    // Conserva il blocco preesistente per ogni POPBUS non virtuale.
    if (isPopbusSlot(quotation) && quotation.is_pool &&
        !String(quotation.id).startsWith('virtual_pop_')) {
      return res.status(409).json({ error: 'POPBUS: opzione non virtuale non prenotabile tramite formazione' });
    }
    // Il cliente non puo' selezionare un ID virtuale e ottenere una corsa reale,
    // o viceversa, riutilizzando dati di ricerca precedenti.
    if (isPopbusSlot(quotation) &&
        String(selected.id).startsWith('virtual_pop_') !== String(quotation.id).startsWith('virtual_pop_')) {
      return res.status(409).json({ error: 'Identita POPBUS cambiata: ripetere la ricerca' });
    }
    // La quotazione fresca prevale su tutti i campi operativi forniti dal client.
    // Nessun ID di fermata o nodo territoriale viene accettato dal client.
    if(walletPopbus && (!isL2WalletQuote(quotation)||eventoId!=null||req.body.punti_da_confermare!==true)) {
      throw Object.assign(new Error('Wallet PopBus non disponibile per questa quotazione'),{status:409,code:'WALLET_SERVICE_UNSUPPORTED'});
    }
    const prezzoConcordato = Math.round(Number(prezzoQuotato) * 100) / 100;
    const massimoPopbus = isPopbusSlot(quotation) ? quotation.prezzo_massimo_popbus : null;
    if ((massimoPopbus != null || req.body.prezzo_massimo_popbus != null) &&
        (typeof req.body.prezzo_massimo_popbus !== 'number' || req.body.prezzo_massimo_popbus !== massimoPopbus)) {
      return res.status(409).json({ error: 'Il tetto PopBus è cambiato: ripeti la ricerca e autorizza il nuovo importo' });
    }
    if (massimoPopbus > prezzoConcordato && usaWallet && !walletPopbus) {
      return res.status(409).json({ error: 'Per il tetto PopBus è richiesta una preautorizzazione su carta' });
    }
    const walletCeiling=massimoPopbus??prezzoConcordato;
    if(walletPopbus&&(!Number.isFinite(walletCeiling)||walletCeiling<prezzoConcordato||req.body.wallet_popbus_max!==walletCeiling))
      throw Object.assign(new Error('Conferma esplicitamente il massimo riservato sul Wallet'),{status:409,code:'POPBUS_WALLET_CEILING_REQUIRED'});
    const importoAutorizzato = walletPopbus?walletCeiling:prezzoConcordato;
    const slot = { ...quotation, start_datetime: when, posti_richiesti: count };
    const popbusDeadline = isPopbusSlot(slot) ? resolveConfirmationDeadline(slot.start_datetime, req.body.scadenza_conferma_ore ?? 24) : null;
    // Non permettere che il tipo dichiarato dal client cambi il tipo della quotazione.
    if (isPopbusSlot(slot) !== isPopbusSlot(quotation)) {
      return res.status(409).json({ error: 'Tipo di opzione cambiato: ripetere la ricerca' });
    }
    // Distinzione basata SOLO sulla quotazione fresca, non sul tipo manipolabile dal client.
    const nuovaCondivisibile = !isPopbusSlot(quotation) &&
      sanitizedRequestedType(type) === 'condivisa' &&
      String(quotation.id).startsWith('priv_') && quotation.tipo === 'privata';
    if(!transaction) {
      await client.query('BEGIN');
      transaction = true;
    }

    await lockCommercialAccountTx(client,req.user.id);
    const approvedCommercialIds = await verificaDomanda(client, [quotation], assertCommercialBooking);
    if (quotation.is_pool === true) slot.veicoli_pool_ids = approvedCommercialIds[0];
    const pixelValidated = isPopbusSlot(slot) ? await validatePixelStops(client, slot, quotation) : null;
    // Fase 3: gli ID ricevuti dal client sono SOLO una richiesta di selezione.
    // Non consentire di sostituire le fermate della quotazione fresca con una
    // coppia diversa senza una nuova quotazione server e validazione PIXEL.
    // La coppia del preventivo e' gia' stata verificata da validatePixelStops.
    const requestedStopIds = [req.body.origine_fermata_id, req.body.destinazione_fermata_id];
    if (!quotation.livello_popbus && isPopbusSlot(quotation) && quotation.fermate_catalogo_prenotabili === true &&
        requestedStopIds.some(v => v === undefined || v === null)) {
      throw Object.assign(new Error('Conferma esplicitamente le fermate della coppia quotata'), { status: 409, code: 'STOP_PAIR_SELECTION_REQUIRED' });
    }
    if (requestedStopIds.some(v => v !== undefined && v !== null)) {
      if (!isPopbusSlot(quotation) || requestedStopIds.some(v => v === undefined || v === null)) {
        throw Object.assign(new Error('Selezione fermate incompleta o non applicabile'), { status: 409 });
      }
      const validId = value => {
        if (typeof value !== 'string' && typeof value !== 'number') return null;
        const text = String(value).trim();
        return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? text : null;
      };
      const pickupId = validId(requestedStopIds[0]);
      const dropoffId = validId(requestedStopIds[1]);
      if (!pickupId || !dropoffId || pickupId === dropoffId ||
          pickupId !== String(pixelValidated?.origine_fermata_id ?? '') ||
          dropoffId !== String(pixelValidated?.destinazione_fermata_id ?? '')) {
        throw Object.assign(new Error('La coppia selezionata non corrisponde alla quotazione valida: ripetere la ricerca'), {
          status: 409, code: 'STOP_PAIR_REQUOTE_REQUIRED'
        });
      }
    }
    if (pixelValidated?.stato_territoriale && pixelValidated.stato_territoriale !== 'validato' &&
        ((usaWallet && !walletPopbus) || req.body.punti_da_confermare !== true)) {
      throw Object.assign(new Error('Conferma i punti provvisori e usa la preautorizzazione su carta'), {status:409});
    }
    if (pixelValidated) await rejectDuplicate(client, req.user.id, pixelValidated, when, count);
    // 🔒 Sanitizzazione sicura del tipo corsa per rispettare il vincolo CHECK ('privata', 'condivisa', 'riempimento')
    const sanitizedType = sanitizedRequestedType(type);
     // Non permettere di convertire un risultato privato in una nuova condivisa
     // senza un preventivo Modello A calcolato e verificato dal server.
     if (!isPopbusSlot(quotation) && sanitizedType === 'condivisa' &&
         (!nuovaCondivisibile && (quotation.tipo !== 'condivisa' || quotation.modello_a !== true))) {
       throw Object.assign(new Error('Modello A: opzione condivisa non quotabile; ripetere la ricerca'), { status: 409 });
     }
     if (!isPopbusSlot(quotation) && quotation.tipo === 'condivisa' && sanitizedType !== 'condivisa') {
       throw Object.assign(new Error('Tipo corsa non coerente con la quotazione condivisa'), { status: 409 });
     }

    // Nessun return con transazione aperta: un 409 e' gestito dal catch con ROLLBACK.
    const clienteId = req.user.id;
    let pagatoConWallet = false;
    let walletDebitCents = null;

    // ================= CONTROLLO E GESTIONE WALLET =================
     // PRODUCTION_WALLET_EXPLICIT_PAYMENT_V1
     if (usaWallet && !walletPopbus && (
       sanitizedType !== 'privata' ||
       quotation.tipo !== 'privata' ||
       isPopbusSlot(quotation) ||
       nuovaCondivisibile
     )) {
       throw Object.assign(
         new Error('Wallet non disponibile per questo servizio'),
         {
           status:409,
           code:'WALLET_SERVICE_UNSUPPORTED'
         }
       );
     }
    if (usaWallet && !walletPopbus) {
      // WALLET_GLOBAL_GUARD_V1897
      await lockWalletUser(client,clienteId);
      const walletBalance = await getWalletBalance(client,clienteId);
      const requiredCents = Math.round(prezzoConcordato * 100);
      walletDebitCents = requiredCents;
      if (!Number.isSafeInteger(requiredCents) || requiredCents <= 0) throw Object.assign(new Error('Importo Wallet non valido'),{status:409});
      if (walletBalance.overdrawn) throw Object.assign(new Error('Integrita saldo Wallet non valida'),{status:409});
      if (walletBalance.availableCents >= requiredCents) {
        pagatoConWallet = true;
      } else {
        throw Object.assign(
           new Error('Saldo Wallet disponibile insufficiente'),
           {
             status:409,
             code:'WALLET_INSUFFICIENT_FUNDS',
             availableCents:walletBalance.availableCents,
             requiredCents,
             missingCents:requiredCents-walletBalance.availableCents
           }
         );
      }
    }



    if (usaWallet && !pagatoConWallet && !walletPopbus) {
       throw Object.assign(
         new Error('Pagamento Wallet non completato'),
         {
           status:409,
           code:'WALLET_PAYMENT_NOT_COMPLETED'
         }
       );
     }

     if (!pagatoConWallet && !walletPopbus) {
      console.log(`💳 [PAYMENT:${requestId}] Creazione Stripe PaymentIntent per importo: €${prezzo}`);
      paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(importoAutorizzato * 100),
        currency: 'eur',
        metadata: { tipo: isPopbusSlot(slot) ? 'popbus' : sanitizedType, clienteId: clienteId.toString(), requestId },
        capture_method: 'manual',
      });
    }
    
    console.log(`🔄 [PAYMENT:${requestId}] Transazione SQL avviata (BEGIN)`);

    const pendingRows = [];

    if (pagatoConWallet) {
      console.log(`📝 [PAYMENT:${requestId}] Inserimento transazione wallet nel DB...`);
      await client.query(
        `INSERT INTO transazioni_wallet (utente_id, tipo, importo, riferimento_id) 
         VALUES ($1, 'pagamento_corsa', $2, $3)`,
        [clienteId, '-'+String(BigInt(walletDebitCents)/100n)+'.'+String(BigInt(walletDebitCents)%100n).padStart(2,'0'), requestId]
      );
      console.log(`✅ [PAYMENT:${requestId}] Transazione wallet registrata.`);
    }

    // 🔒 GESTIONE SLOT UNICO E ESTRAZIONE INDIRIZZI (Con supporto a ricerca personalizzata)
    // Compatibilità: in assenza dei punti dettagliati, si utilizzano quelli della ricerca.
    // Il frontend deve inviare origineDesiderata/destinazioneDesiderata per i punti Google Places.
    const origineRichiesta = puntoDesiderato(req.body.origineDesiderata, o, 'origine desiderata');
    const destinazioneRichiesta = puntoDesiderato(req.body.destinazioneDesiderata, d, 'destinazione desiderata');
    // I punti desiderati descrivono la ricerca del passeggero.
    // Le fermate operative sono quelle validate dal preventivo server-side,
    // e vengono salvate separatamente nel ramo POPBUS sottostante.
    const finalOrigine = { lat: origineRichiesta.lat, lon: origineRichiesta.lon };
    const finalDestinazione = { lat: destinazioneRichiesta.lat, lon: destinazioneRichiesta.lon };

    const origineAddress = origineRichiesta.indirizzo || slot.origine_address || slot.origineAddress ||
      `Posizione (${finalOrigine.lat.toFixed(4)}, ${finalOrigine.lon.toFixed(4)})`;
    const destinazioneAddress = destinazioneRichiesta.indirizzo || slot.destinazione_address || slot.destinazioneAddress ||
      `Destinazione (${finalDestinazione.lat.toFixed(4)}, ${finalDestinazione.lon.toFixed(4)})`;

    console.log(`🔍 [PAYMENT:${requestId}] Analisi Slot Unico: ID=${slot.id}, VeicoloID=${slot.veicolo_id}, is_pool=${slot.is_pool}`);

    const isPopBus = isPopbusSlot(slot);

    let savedRow;

    if (isPopBus) {
      // PIXEL e' la fonte autorevole per i nodi territoriali POPBUS.
      // get_or_create_node() non garantisce ID della tabella nodi_territoriali
      // e non deve alimentare le colonne soggette alle relative foreign key.
      const startNodeId = Number(pixelValidated?.origine_nodo_territoriale_id);
      const endNodeId = Number(pixelValidated?.destinazione_nodo_territoriale_id);
      if (!Number.isSafeInteger(startNodeId) || startNodeId <= 0 ||
          !Number.isSafeInteger(endNodeId) || endNodeId <= 0 ||
          startNodeId === endNodeId) {
        throw Object.assign(new Error('Nodi territoriali PIXEL non validi'), { status: 409 });
      }
      console.log(`[PIXEL-NODES:${requestId}] Nodi territoriali validati: ${startNodeId} -> ${endNodeId}`);

      const raccolta = pixelValidated.raccolta_popbus;
      const puntiCatalogo = pixelValidated.fermate_catalogo;
      const salita = puntiCatalogo?.salita ?? (raccolta && !pixelValidated.raccolta_google ? raccolta : finalOrigine);
      const discesa = puntiCatalogo?.discesa ?? finalDestinazione;
      const result = await client.query(
        `INSERT INTO richieste_pop_bus (
          cliente_id, origine, destinazione, start_datetime, posti_richiesti, stato,
          start_node_id, end_node_id, classe, origine_address, destinazione_address, prezzo, payment_intent_id, request_id,
           origine_nodo_territoriale_id, destinazione_nodo_territoriale_id, origine_fermata_id, destinazione_fermata_id, scadenza_conferma_ore, conferma_entro, prezzo_massimo_autorizzato,
           origine_richiesta, stato_territoriale, territorio_snapshot, evento_id
        )
         VALUES (
          $1,
          ST_SetSRID(ST_MakePoint($2,$3),4326),
          ST_SetSRID(ST_MakePoint($4,$5),4326),
          $6, $7, 'in_attesa', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb, $24, $25::jsonb, $26
        ) RETURNING *`,
        [
          clienteId,
          salita.lon, salita.lat,
          discesa.lon, discesa.lat,
          slot.start_datetime,
          slot.posti_richiesti || 1,
          startNodeId,
          endNodeId,
          slot.classe || 'STANDARD',
          puntiCatalogo?.salita.nome ?? raccolta?.nome ?? origineAddress,
          puntiCatalogo?.discesa.nome ?? destinazioneAddress,
          prezzoConcordato,
          walletPopbus ? popbusHoldReference(requestId) : pagatoConWallet ? `wallet_${requestId}` : paymentIntent.id,
          requestId,
          pixelValidated.origine_nodo_territoriale_id,
          pixelValidated.destinazione_nodo_territoriale_id,
          pixelValidated.origine_fermata_id,
          pixelValidated.destinazione_fermata_id,
          popbusDeadline.hours,
          popbusDeadline.deadline,
          pagatoConWallet ? null : importoAutorizzato,
          (raccolta || puntiCatalogo) ? JSON.stringify({
            ...finalOrigine, indirizzo: origineAddress,
            ...(quotation.evento_id && {evento_id: quotation.evento_id, evento_tratta: quotation.evento_tratta}),
            ...(pixelValidated.raccolta_google && { raccolta_google: true })
          }) : null,
          pixelValidated.stato_territoriale ?? 'validato',
          pixelValidated.stato_territoriale && pixelValidated.stato_territoriale !== 'validato' ? snapshotTerritorio(pixelValidated) : null, quotation.evento_id ?? null
        ]
      );

      savedRow = result.rows[0];
      console.log(`✅ [DEBUG-INSERT:${requestId}] Inserimento richieste_pop_bus completato con ID: ${savedRow.id}`);

    } else {
      if (slot.veicolo_id === undefined || slot.veicolo_id === null) {
        console.error(`🚨 [PAYMENT:${requestId}] ERRORE CRITICO: Lo slot ${slot.id} non ha veicolo_id!`);
        throw new Error(`Dato corrotto: veicolo_id mancante per lo slot ${slot.id}`);
      }

      // Unita' canoniche: distanza in km, durata in minuti. Dati dalla quotazione server.
      const distanza = Number(quotation.distanzaKm ??
        (quotation.distanza_metri != null ? Number(quotation.distanza_metri) / 1000 : quotation.distanza));
      const durata = Number(quotation.durata_minuti ?? quotation.durataMinuti);
      if (!Number.isFinite(distanza) || distanza <= 0 || !Number.isFinite(durata) || durata <= 0) {
        throw Object.assign(new Error('Distanza/durata non quotate dal server'), { status: 409 });
      }

      // Estrazione offset ed indici polyline dallo slot (con supporto a diverse nomenclature)
      const startOffset = slot.startOffset ?? slot.start_offset ?? null;
      const endOffset = slot.endOffset ?? slot.end_offset ?? null;
      const startIndexPolyline = slot.start_index_polyline ?? slot.startIndexPolyline ?? 0;
      const endIndexPolyline = slot.end_index_polyline ?? slot.endIndexPolyline ?? 100;

      // Estraiamo l'ID della corsa dallo slot se si sta agganciando a una corsa condivisa esistente
      const corsaIdToSave = nuovaCondivisibile || quotation.tipo === 'privata'
        ? null : Number(quotation.corsa_id ?? quotation.id);
      if (sanitizedType === 'condivisa' && !nuovaCondivisibile &&
          (!Number.isSafeInteger(corsaIdToSave) || corsaIdToSave <= 0)) {
        throw Object.assign(new Error('Corsa condivisa senza ID valido'), { status: 409 });
      }

      // Identità della tratta ricavata dalla quotazione fresca, mai dal payload client.
      let trattaIdToSave = null;
      if (sanitizedType === 'condivisa' && !nuovaCondivisibile) {
        trattaIdToSave = Number(quotation.tratta_id);
        if (!Number.isSafeInteger(trattaIdToSave) || trattaIdToSave <= 0) {
          throw Object.assign(new Error('Tratta NCC non disponibile: ripetere la ricerca'), { status: 409 });
        }
        const verificaTratta = await client.query(`
          SELECT t.id, t.direzione, t.stato_temporale, t.partenza_prevista
          FROM public.corse_tratte t
          JOIN public.corse c ON c.id = t.corsa_id
          WHERE t.id = $1 AND t.corsa_id = $2
            AND c.veicolo_id = $3
            AND c.tipo_corsa = 'condivisa'
            AND c.stato = 'prenotabile'
            AND (
               (t.stato_temporale = 'programmato' AND t.partenza_prevista IS NOT NULL)
               OR (t.direzione = 'ritorno' AND t.stato_temporale = 'flessibile'
                  AND t.partenza_prevista IS NULL AND t.prima_prenotazione_id IS NULL)
             )
          FOR SHARE OF t, c
        `, [trattaIdToSave, corsaIdToSave, slot.veicolo_id]);
        // Diagnostica di sola lettura: identifica quale condizione genera il 409 NCC.
        console.log('[NCC PAYMENT VALIDATION]', JSON.stringify({
          requestId,
          corsaIdToSave,
          trattaIdToSave,
          veicoloId: slot.veicolo_id,
          quotation_stato_temporale: quotation.stato_temporale ?? null,
          quotation_stato_temporale_presente: Object.prototype.hasOwnProperty.call(quotation, 'stato_temporale'),
          quotation_tratta_id: quotation.tratta_id ?? null,
          rowCount: verificaTratta.rowCount,
          db_stato_temporale: verificaTratta.rows[0]?.stato_temporale ?? null,
          db_direzione: verificaTratta.rows[0]?.direzione ?? null,
          db_partenza_prevista: verificaTratta.rows[0]?.partenza_prevista ?? null,
          motivo_potenziale: verificaTratta.rowCount !== 1
            ? 'QUERY_NON_RESTITUISCE_UNA_RIGA'
            : ((quotation.stato_temporale === 'flessibile') !==
               (verificaTratta.rows[0].stato_temporale === 'flessibile'))
              ? 'STATO_TEMPORALE_NON_COINCIDE'
              : 'VALIDAZIONE_OK'
        }));
        // La query SQL verifica lo stato reale della tratta sotto lock.
        // Una quotazione priva di stato_temporale non deve essere interpretata
        // come "programmato" e causare un falso conflitto sul ritorno flessibile.
        if (verificaTratta.rowCount !== 1) {
          throw Object.assign(new Error('Tratta NCC non più disponibile: ripetere la ricerca'), { status: 409 });
        }
        const statoTemporaleDB = verificaTratta.rows[0].stato_temporale;
        const statoTemporaleQuotazione = quotation.stato_temporale;
        if (statoTemporaleQuotazione != null && statoTemporaleQuotazione !== statoTemporaleDB) {
          throw Object.assign(new Error('Stato temporale NCC cambiato: ripetere la ricerca'), { status: 409 });
        }
        if (![startOffset, endOffset].every(v => v != null && Number.isFinite(Number(v))) ||
            Number(startOffset) < 0 || Number(endOffset) <= Number(startOffset)) {
          throw Object.assign(new Error('Intervallo tratta non valido: ripetere la ricerca'), { status: 409 });
        }
      }

      console.log(`🚗 [DEBUG-INSERT:${requestId}] Inserimento nella tabella pending per veicolo_id: ${slot.veicolo_id}, corsa_id: ${corsaIdToSave}, start_offset: ${startOffset}, end_offset: ${endOffset}`);

      const result = await client.query(
        `INSERT INTO pending (
          veicolo_id, cliente_id, start_datetime, posti_richiesti, tipo_corsa, prezzo, 
          distanza, durata, expires_at, origine, destinazione, stato, payment_intent_id, request_id,
          origine_address, destinazione_address, corsa_id,
          start_offset, end_offset, start_index_polyline, end_index_polyline, tratta_id, prezzo_riempimento_concordato,
          base_condivisa_riempimento, percentuale_condivisa_riempimento
        )
         VALUES (
          $1, $2, $3, $4, $5, $6, $7, ($8::numeric * INTERVAL '1 minute'), $9,
          ST_SetSRID(ST_MakePoint($10,$11),4326),
          ST_SetSRID(ST_MakePoint($12,$13),4326),
          'pending', $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23, $24, $25, $26
        ) RETURNING *`,
        [
          slot.veicolo_id,
          clienteId,
          slot.start_datetime,
          slot.posti_richiesti || 1,
          sanitizedType,
          prezzoConcordato,
          distanza,
          durata,
          expiresAt,
          finalOrigine.lon,
          finalOrigine.lat,
          finalDestinazione.lon,
          finalDestinazione.lat,
          pagatoConWallet ? `wallet_${requestId}` : paymentIntent.id,
          requestId,
          origineAddress,
          destinazioneAddress,
          corsaIdToSave,
          startOffset,
          endOffset,
          startIndexPolyline,
          endIndexPolyline,
          trattaIdToSave,
          sanitizedType === 'privata',
          primaCondivisa ? quotation.baseCondivisaRiempimento ?? null : null,
          primaCondivisa ? quotation.percentualeCondivisaRiempimento ?? null : null
        ]
      );

      savedRow = result.rows[0];
      console.log(`✅ [DEBUG-INSERT:${requestId}] Inserimento pending completato con ID: ${savedRow.id}`);

      console.log(`📦 [DEBUG-CACHE:${requestId}] Aggiornamento cache prenotazioni per ID: ${savedRow.id}`);
      // Cache dopo COMMIT.
    }
    
    pendingRows.push(savedRow);
    console.log(`📝 [PAYMENT:${requestId}] Record inserito correttamente: ${savedRow.id}`);

    if(walletPopbus){
      if(!walletKey||!isPopBus||pendingRows.length!==1)throw Error('POPBUS_ATTEMPT_INVALID_STATE');
      await completePopbusWalletAttemptTx(client,{userId:clienteId,key:walletKey,requestId:savedRow.id,requestToken:requestId});
    }
    if(pagatoConWallet) {

      if(!walletKey || isPopBus || pendingRows.length !== 1) {
        throw Object.assign(
          new Error('Registro Wallet non coerente'),
          {
            status:409,
            code:'BOOKING_IDEMPOTENCY_FINANCIAL_CONFLICT'
          }
        );
      }

      await completeWalletBookingTx(
        client,{
          userId:clienteId,
          key:walletKey,
          requestId,
          pendingId:savedRow.id,
          amountCents:walletDebitCents
        }
      );
    }

    commitStarted=true;

    const bookingCommit = await client.query('COMMIT');

    if(bookingCommit.command !== 'COMMIT') {
      throw new Error('BOOKING_COMMIT_REJECTED');
    }

    committed=true;
    transaction=false;
    if(!isPopBus){try{await upsertPrenotazione(savedRow);}catch(e){console.error('[CACHE POSTCOMMIT]',e.message);}}
    // ================= NOTIFICA DRIVER / AUTISTA =================
    try {
      console.log(`📢 [NOTIFY_DRIVER:${requestId}] Ricerca autista per invio notifica (Veicolo ID: ${slot.veicolo_id})...`);
      
      let driverId = savedRow.driver_id || savedRow.autista_id;

      if (!driverId && slot.veicolo_id) {
        const veicoloRes = await client.query(
          "SELECT driver_id FROM veicolo WHERE id = $1",
          [slot.veicolo_id]
        );
        driverId = veicoloRes.rows[0]?.driver_id;
      }

      if (driverId && !Number.isNaN(Number(driverId))) {
        console.log(`📢 [NOTIFY_DRIVER:${requestId}] Invio notifica all'autista ID: ${driverId}`);
        await notifyUser(Number(driverId), {
          type: 'NEW_REQUEST',
          ...driverRequestCopy(savedRow, { popbus: isPopBus }),
          role: 'driver',
          data: { requestId, rowId: savedRow.id, type: sanitizedType, start_datetime: slot.start_datetime }
        });
        console.log(`✅ [NOTIFY_DRIVER:${requestId}] Notifica autista inviata.`);
      } else {
        console.log(`⚠️ [NOTIFY_DRIVER:${requestId}] Nessun driver_id trovato per il veicolo.`);
      }
    } catch (notifyErr) {
      console.error(`⚠️ [NOTIFY_DRIVER:${requestId}] Errore durante l'invio della notifica all'autista:`, notifyErr);
    }

    // ================= NOTIFICA CLIENTE =================
    try {
      await notifyUser(Number(clienteId), {
        type: 'REQUEST_CREATED',
        ...(walletPopbus ? {title:"Richiesta PopBus inviata",message:"Credito riservato. Nessun addebito definitivo prima della fine della corsa."} : clientRequestCreatedCopy(savedRow, { popbus: isPopBus, paidWithWallet: pagatoConWallet })),
        role: 'cliente',
        data: { requestId, rowId: savedRow.id, type: sanitizedType, start_datetime: slot.start_datetime }
      });
      console.log(`✅ [NOTIFY_CLIENT:${requestId}] Notifica cliente inviata.`);
    } catch (notifyErr) {
      console.error(`⚠️ [NOTIFY_CLIENT:${requestId}] Errore durante l'invio della notifica cliente:`, notifyErr);
    }


    console.log(`✅ [PAYMENT:${requestId}] Transazione SQL completata con successo (COMMIT).`);

    res.json({
      ...(isPopBus && { stato: savedRow.stato, stato_territoriale: savedRow.stato_territoriale, confermata: false }),
      importoAutorizzato,
      pagatoConWallet, 
      ...(walletPopbus && {creditoRiservato:true}),
      clientSecret: pagatoConWallet || walletPopbus ? null : paymentIntent.client_secret,
      pending: pendingRows, 
      requestId 
    });

  } catch (err) {
    if(transaction&&!committed) {
      try {
        await client.query('ROLLBACK');
        transaction=false;
      } catch(rollbackError) {
        discardClient=true;
        console.error('[PAYMENT ROLLBACK]',rollbackError);
      }
    }
    if(!committed && !commitStarted && paymentIntent) {
      try {
        await stripe.paymentIntents.cancel(paymentIntent.id);
      } catch(e) {
        console.error('[PAYMENT CANCEL]',e.message);
      }
    }

    if(commitStarted && !committed) {

      discardClient=true;

      console.error(
        '[BOOKING COMMIT REQUIRES RECONCILIATION]',
        requestId,
        err.code || err.name
      );

      res.set('Retry-After','5');

      return res.status(503).json({
        code:'BOOKING_COMMIT_REQUIRES_RECONCILIATION',
        error:'Esito da verificare. Non avviare un nuovo pagamento.',
        requestId
      });
    }

    if(
      walletRequest &&
      ['55P03','40P01','40001'].includes(err.code)
    ) {
      res.set('Retry-After','5');

      return res.status(503).json({
        code:'BOOKING_IDEMPOTENCY_RETRY',
        error:'Richiesta temporaneamente occupata. Riprovare con la stessa chiave.'
      });
    }
    console.error(`❌ [PAYMENT:${requestId}] Errore critico intercettato. Rollback eseguito.`, err.code ?? err.name);
    // PRODUCTION_WALLET_API_RESPONSE_V1
    const publicWalletCodes = new Set([
      'WALLET_INSUFFICIENT_FUNDS',
      'WALLET_SERVICE_UNSUPPORTED',
      'WALLET_PAYMENT_NOT_COMPLETED',
      'BOOKING_IDEMPOTENCY_KEY_INVALID',
      'BOOKING_PAYMENT_METHOD_INVALID',
      'BOOKING_IDEMPOTENCY_CANCELLED',
      'BOOKING_IDEMPOTENCY_PAYLOAD_CONFLICT',
      'BOOKING_IDEMPOTENCY_IN_PROGRESS',
      'BOOKING_IDEMPOTENCY_RECONCILIATION_REQUIRED',
      'BOOKING_IDEMPOTENCY_REQUEST_CLOSED',
      'BOOKING_IDEMPOTENCY_FINANCIAL_CONFLICT',
      'BOOKING_IDEMPOTENCY_COMPLETION_CONFLICT'
    ]);

    const publicStatus =
      Number.isInteger(err.status) &&
      err.status >= 400 &&
      err.status < 500
        ? err.status
        : 500;

    const response = {
      error: publicStatus === 500
        ? 'Prenotazione non completata'
        : err.message
    };

    if(
       [400,409].includes(publicStatus) &&
       publicWalletCodes.has(err.code)
    ) {

      response.code = err.code;

      if(err.code === 'WALLET_INSUFFICIENT_FUNDS') {

        for(const key of [
          'availableCents',
          'requiredCents',
          'missingCents'
        ]) {
          if(Number.isSafeInteger(err[key]) &&
             err[key] >= 0) {
            response[key] = err[key];
          }
        }
      }
    }

    if(err.code === 'POPBUS_DEADLINE_TOO_CLOSE' &&
       publicStatus < 500) {
      response.code = err.code;
    }

    return res.status(publicStatus).json(response);
  } finally {

    // Anche i return anticipati devono chiudere
    // la transazione Wallet prima di restituire
    // la connessione al pool.

    if(transaction&&!committed) {
      try {
        await client.query('ROLLBACK');
        transaction=false;
      } catch(error) {
        discardClient=true;
        console.error('[BOOKING FINAL ROLLBACK]',error);
      }
    }

    client.release(discardClient);
    console.log(`🔌 [PAYMENT:${requestId}] Connessione al database rilasciata.`);
  }
});


// ==============================================================
// A/R STEP 2 — PREVIEW DI SOLA LETTURA, SENZA PREAUTORIZZAZIONI
// L'endpoint singolo /payment-intent rimane invariato.
// POST /api/booking/ar/preview
// Body: { tratte: [{ ar_tratta:'andata', slot:{...}, type:'privata'|'condivisa'|'popbus' },
//                 { ar_tratta:'ritorno', slot:{...}, type:'...' }] }
// NON costituisce una prenotazione né una garanzia di disponibilità.
// ==============================================================
router.post('/ar/preview', authMiddleware, async (req, res) => {
  const tratte = req.body?.tratte;
  if (!Array.isArray(tratte) || tratte.length !== 2 ||
      tratte[0]?.ar_tratta !== 'andata' || tratte[1]?.ar_tratta !== 'ritorno') {
    return res.status(400).json({ code: 'AR_INVALID_LEGS', error: 'Servono andata e ritorno, in quest’ordine' });
  }
  const result = [];
  try {
    for (const item of tratte) {
      const selected = item?.slot;
      if (!selected || typeof selected !== 'object') {
        return res.status(400).json({ code: 'AR_INVALID_SLOT', error: `Slot ${item.ar_tratta} mancante` });
      }
      const o = selected.origine;
      const d = selected.destinazione;
      // Non usare coordinate globali di ricerca: il ritorno ha origine/destinazione proprie.
      const origine = puntoDesiderato(o, null, `${item.ar_tratta} origine`);
      const destinazione = puntoDesiderato(d, null, `${item.ar_tratta} destinazione`);
      const count = Number(selected.posti_richiesti);
      const when = selected.start_datetime;
      if (!Number.isSafeInteger(count) || count <= 0 ||
          !when || !Number.isFinite(new Date(when).getTime()) || new Date(when).getTime() <= Date.now()) {
        return res.status(400).json({ code: 'AR_INVALID_DATE_SEATS', error: `Data o passeggeri ${item.ar_tratta} non validi` });
      }
      const fresh = await cercaSlotUltra({
        coord: { lat: origine.lat, lon: origine.lon },
        coordDest: { lat: destinazione.lat, lon: destinazione.lon },
        posti_richiesti: count,
        evento_id: req.body.evento_id ?? selected.evento_id, evento_tratta: item.ar_tratta, punti_da_confermare: item.punti_da_confermare === true,
        start_datetime: when
      });
      const quote = fresh.find(x =>
        String(x.id) === String(selected.id) &&
        (x.tipo !== 'condivisa' ||
          (selected.tratta_id != null && String(x.tratta_id) === String(selected.tratta_id)))
      );
      if (!quote || quote.prezzo == null || quote.prezzo === '' ||
          !Number.isFinite(Number(quote.prezzo)) || Math.round(Number(quote.prezzo) * 100) < 50) {
        return res.status(409).json({ code: 'AR_QUOTE_CHANGED', error: `Quotazione ${item.ar_tratta} non disponibile: ripetere la ricerca` });
      }
      const isPop = isPopbusSlot(quote);
      const activePop = isPop && (quote.tipo_corsa === 'riempimento' ||
        quote.attivazione_stato === 'confermata' ||
        (quote.corsa_id != null && !String(quote.id).startsWith('virtual_pop_')));
      if (activePop || (isPop && quote.is_pool && !String(quote.id).startsWith('virtual_pop_'))) {
        return res.status(409).json({ code: 'POPBUS_ACTIVE_BOOKING_NOT_READY', error: `PopBus ${item.ar_tratta} già attivo: prenotazione diretta non disponibile` });
      }
      if (isPop && String(selected.id).startsWith('virtual_pop_') !== String(quote.id).startsWith('virtual_pop_')) {
        return res.status(409).json({ code: 'AR_POPBUS_ID_CHANGED', error: `Identità PopBus ${item.ar_tratta} cambiata` });
      }
      if (item.type !== 'privata' && item.type !== 'condivisa' && item.type !== 'popbus') {
        return res.status(400).json({ code: 'AR_INVALID_TYPE', error: `Tipo ${item.ar_tratta} non valido` });
      }
      if (isPop !== (item.type === 'popbus')) {
        return res.status(409).json({ code: 'AR_TYPE_CHANGED', error: `Tipo ${item.ar_tratta} non coerente con la quotazione` });
      }
      if (!isPop && item.type === 'condivisa' &&
          !(quote.tipo === 'condivisa' && quote.modello_a === true)) {
        // La conversione da privata a condivisa richiede la verifica Modello A
        // che verrà gestita dal coordinatore; non dichiararla disponibile qui.
        return res.status(409).json({ code: 'AR_MODEL_A_NOT_VERIFIED', error: `Modello A ${item.ar_tratta} non verificato` });
      }
      if (!isPop && item.type === 'privata' && quote.tipo !== 'privata') {
        return res.status(409).json({ code: 'AR_TYPE_CHANGED', error: `Opzione ${item.ar_tratta} non privata` });
      }
      result.push({
        ar_tratta: item.ar_tratta,
        tipo: item.type,
        id: String(quote.id),
        tratta_id: quote.tratta_id ?? null,
        prezzo: Number((Math.round(Number(quote.prezzo) * 100) / 100).toFixed(2)),
        posti_richiesti: count,
        start_datetime: when
      });
    }
    if (new Date(result[1].start_datetime).getTime() <= new Date(result[0].start_datetime).getTime()) {
      return res.status(400).json({ code: 'AR_INVALID_ORDER', error: 'Il ritorno deve essere successivo all’andata' });
    }
    const totaleCentesimi = result.reduce((sum, r) => sum + Math.round(r.prezzo * 100), 0);
    return res.json({
      stato: 'preview_non_prenotabile',
      pagamento_abilitato: false,
      tratte: result,
      prezzo_totale: totaleCentesimi / 100,
      messaggio: 'Preventivo indicativo ricalcolato: nessuna richiesta o autorizzazione Stripe creata'
    });
  } catch (err) {
    console.error('[AR PREVIEW]', err);
    return res.status(err.status || 500).json({ code: 'AR_PREVIEW_ERROR', error: err.status ? err.message : 'Errore nel ricalcolo A/R' });
  }
});


// A/R NCC STEP 4: preparazione atomica dei due pending e due PI manuali.
// Capacita' di checkout: il server resta l'autorita' per tutti i flag commerciali.
router.get('/checkout-capabilities', (req,res) => {
  res.set('Cache-Control','no-store');
  const stripeEnabled=launchEnabled('STRIPE_BOOKING_ENABLED');
  const arEnabled=stripeEnabled&&launchEnabled('AR_BOOKING_ENABLED');
  const live=process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_')===true;
  const test=process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')===true;
  res.json({oneWayCard:stripeEnabled,privateARLive:arEnabled&&live&&launchEnabled('PRIVATE_AR_LIVE_ENABLED'),
    privateARTest:arEnabled&&test&&launchEnabled('PRIVATE_AR_PROVISIONAL_TEST_ENABLED'),
    sharedAR:arEnabled&&test&&launchEnabled('SHARED_AR_TEST_ENABLED'),popbusAR:arEnabled&&launchEnabled('POPBUS_BOOKING_ENABLED')&&popbusArCheckoutEnabled()});
});

// Il checkout A/R non abilita accettazione o cattura individuale.
router.post(['/ar/payment-intents', '/ar/private-test/payment-intents', '/ar/private/payment-intents', '/ar/shared-test/payment-intents'], authMiddleware, requireLaunch('STRIPE_BOOKING_ENABLED','AR_BOOKING_ENABLED'), async (req, res) => {
  if (req.path === '/ar/private/payment-intents' && !(process.env.PRIVATE_AR_LIVE_ENABLED === 'true' && process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_'))) {
    return res.status(503).json({ code: 'PRIVATE_AR_LIVE_DISABLED', error: 'Checkout Privata A/R non disponibile' });
  }
  if (req.path === '/ar/private-test/payment-intents' &&
      (process.env.PRIVATE_AR_PROVISIONAL_TEST_ENABLED !== 'true' ||
       process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_') !== true)) {
    return res.status(503).json({ error: 'Checkout Privata A/R TEST disabilitato sul server', code: 'PRIVATE_AR_TEST_DISABLED' });
  }
  const shared = req.path === '/ar/shared-test/payment-intents';
  const type = shared ? 'condivisa' : 'privata';
  if (shared && (process.env.SHARED_AR_TEST_ENABLED !== 'true' || !process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_'))) {
    return res.status(503).json({code:'SHARED_AR_TEST_DISABLED',error:'Checkout Condivisa A/R TEST disabilitato',preparationNotStarted:true});
  }
  const tratte = req.body?.tratte;
  if (!Array.isArray(tratte) || tratte.length !== 2 ||
      tratte[0]?.ar_tratta !== 'andata' || tratte[1]?.ar_tratta !== 'ritorno') {
    return res.status(400).json({ code: 'AR_INVALID_LEGS', error: 'Servono andata e ritorno in ordine' });
  }
  if (req.body?.usaWallet) {
    return res.status(409).json({ code: 'AR_WALLET_NOT_READY', error: 'Wallet A/R non abilitato',preparationNotStarted:true });
  }

  const groupId = uuidv4();
  const expiresAt = new Date(Date.now() + 30 * 60000).toISOString();
  const intents = [];
  let stripeStarted=false;
  let client;
  let transaction = false;
  let committed = false;
  try {
    // Nessun lock DB durante il ricalcolo della ricerca.
    const prepared = [];
    for (const item of tratte) {
      const selected = item?.slot;
      if (!selected || typeof selected !== 'object' || item.type !== type) {
        throw Object.assign(new Error('Tipologia A/R incoerente con il checkout'), { status: 409, code: 'AR_TYPE_NOT_READY' });
      }
      const o = puntoDesiderato(selected.origine, null, 'origine');
      const d = puntoDesiderato(selected.destinazione, null, 'destinazione');
      const count = Number(selected.posti_richiesti);
      const when = selected.start_datetime;
      if (!Number.isSafeInteger(count) || count <= 0 ||
          !Number.isFinite(new Date(when).getTime()) || new Date(when).getTime() <= Date.now()) {
        throw Object.assign(new Error('Data o posti non validi'), { status: 400 });
      }
      const fresh = await cercaSlotUltra({
        coord: { lat: o.lat, lon: o.lon },
        coordDest: { lat: d.lat, lon: d.lon },
        posti_richiesti: count,
        start_datetime: when
      });
      const quote = fresh.find(x => String(x.id) === String(selected.id) && (x.tipo !== 'condivisa' || (selected.tratta_id != null && String(x.tratta_id) === String(selected.tratta_id))));
      const newShared=shared&&quote?.tipo==='privata'&&String(quote.id).startsWith('priv_');
      const existingShared=shared&&quote?.tipo==='condivisa'&&quote.modello_a===true;
      if (!quote || isPopbusSlot(quote) || (shared ? !newShared&&!existingShared : quote.tipo !== 'privata'||!String(quote.id).startsWith('priv_'))) {
        throw Object.assign(new Error('Opzione NCC privata non più disponibile'), { status: 409 });
      }
      const amount=newShared?quote.prezzo_prima_condivisa:quote.prezzo;
      const cents = Math.round(Number(amount) * 100);
      if ((shared || item.prezzo_cents != null) && item.prezzo_cents !== cents) {
        throw Object.assign(new Error('Il prezzo della tratta e cambiato: ripeti la ricerca'), { status: 409, code: 'AR_REQUOTE_REQUIRED' });
      }
      if (amount == null || amount === '' || !Number.isSafeInteger(cents) || cents < 50) {
        throw Object.assign(new Error('Prezzo non quotato dal server'), { status: 409 });
      }
      const distanza = Number(quote.distanzaKm ??
        (quote.distanza_metri != null ? Number(quote.distanza_metri) / 1000 : quote.distanza));
      const durata = Number(quote.durata_minuti ?? quote.durataMinuti);
      if (!Number.isFinite(distanza) || distanza <= 0 || !Number.isFinite(durata) || durata <= 0 ||
          !Number.isSafeInteger(Number(quote.veicolo_id)) || Number(quote.veicolo_id) <= 0) {
        throw Object.assign(new Error('Veicolo, distanza o durata non validi'), { status: 409 });
      }
      const corsaId=existingShared?Number(quote.corsa_id??quote.id):null;
      const trattaId=existingShared?Number(quote.tratta_id):null;
      const startOffset=quote.startOffset??quote.start_offset??null,endOffset=quote.endOffset??quote.end_offset??null;
      const startIndex=quote.start_index_polyline??quote.startIndexPolyline??0,endIndex=quote.end_index_polyline??quote.endIndexPolyline??100;
      if(existingShared&&(!Number.isSafeInteger(corsaId)||corsaId<=0||!Number.isSafeInteger(trattaId)||trattaId<=0||startOffset==null||endOffset==null||!Number.isFinite(Number(startOffset))||!Number.isFinite(Number(endOffset))||Number(startOffset)<0||Number(endOffset)<=Number(startOffset)||!Number.isSafeInteger(Number(startIndex))||!Number.isSafeInteger(Number(endIndex))||Number(startIndex)<0||Number(endIndex)<=Number(startIndex)))throw Object.assign(new Error('Segmento della condivisa non verificato'),{status:409,code:'AR_SHARED_SEGMENT_INVALID'});
      if(shared&&o.lat===d.lat&&o.lon===d.lon)throw Object.assign(new Error('Punti coincidenti'),{status:400});
      prepared.push({ item, quote, o, d, count, when, cents, distanza, durata, newShared, existingShared, corsaId, trattaId, startOffset, endOffset,startIndex,endIndex });
    }
    if(shared&&prepared[0].existingShared&&prepared[1].existingShared&&prepared[0].trattaId===prepared[1].trattaId)throw Object.assign(new Error('Andata e ritorno non possono usare la stessa tratta'),{status:409,code:'AR_SHARED_DUPLICATE_SEGMENT'});
    if (prepared[0].count !== prepared[1].count || new Date(prepared[1].when).getTime() <= new Date(prepared[0].when).getTime()) {
      throw Object.assign(new Error('Il ritorno deve seguire l’andata'), { status: 400 });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    transaction = true;
    await lockCommercialAccountTx(client,req.user.id);
    if(shared){
      const duplicate=await client.query("SELECT id FROM public.ar_gruppi WHERE cliente_id=$1 AND andata_tipo='condivisa' AND ritorno_tipo='condivisa' AND stato IN ('preparazione','in_autorizzazione','autorizzato','in_attesa','pronto') AND expires_at>now() FOR UPDATE",[req.user.id]);
      if(duplicate.rows.length)throw Object.assign(new Error('Completa o annulla il checkout Condivisa A/R precedente'),{status:409,code:'AR_SHARED_CHECKOUT_EXISTS'});
      for(const leg of prepared.filter(x=>x.existingShared).sort((a,b)=>a.corsaId-b.corsaId||a.trattaId-b.trattaId)){
        const check=await client.query("SELECT t.id,t.stato_temporale FROM public.corse_tratte t JOIN public.corse c ON c.id=t.corsa_id WHERE t.id=$1 AND t.corsa_id=$2 AND c.veicolo_id=$3 AND c.tipo_corsa='condivisa' AND c.stato='prenotabile' AND ((t.stato_temporale='programmato' AND t.partenza_prevista IS NOT NULL) OR (t.direzione='ritorno' AND t.stato_temporale='flessibile' AND t.partenza_prevista IS NULL AND t.prima_prenotazione_id IS NULL)) FOR SHARE OF t,c",[leg.trattaId,leg.corsaId,leg.quote.veicolo_id]);
        if(check.rowCount!==1||(leg.quote.stato_temporale!=null&&leg.quote.stato_temporale!==check.rows[0].stato_temporale))throw Object.assign(new Error('Tratta condivisa non disponibile'),{status:409,code:'AR_SHARED_SEGMENT_UNAVAILABLE'});
      }
    }
    await client.query(
      `INSERT INTO public.ar_gruppi
       (id, cliente_id, stato, expires_at, andata_tipo, ritorno_tipo, prezzo_andata_cents, prezzo_ritorno_cents)
       VALUES ($1, $2, 'preparazione', $3, $6, $6, $4, $5)`,
      [groupId, req.user.id, expiresAt, prepared[0].cents, prepared[1].cents,type]
    );

    await assertCommercialBooking(client, prepared.map(x => x.quote));
    const rows = [];
    for (const leg of prepared) {
      const requestId = uuidv4();
      stripeStarted=true;
      const intent = await stripe.paymentIntents.create({
        amount: leg.cents,
        currency: 'eur',
        capture_method: 'manual',
        metadata: {
          tipo: type, clienteId: String(req.user.id), requestId,
          ar_group_id: groupId, ar_tratta: leg.item.ar_tratta, ar_vincolata: 'true'
        }
      }, { idempotencyKey: `turentu-ar-${groupId}-${leg.item.ar_tratta}` });
      intents.push(intent);
      const startOffset = leg.quote.startOffset ?? leg.quote.start_offset ?? null;
      const endOffset = leg.quote.endOffset ?? leg.quote.end_offset ?? null;
      const startIndex = leg.quote.start_index_polyline ?? leg.quote.startIndexPolyline ?? 0;
      const endIndex = leg.quote.end_index_polyline ?? leg.quote.endIndexPolyline ?? 100;
      const origineAddress = leg.o.indirizzo || leg.quote.origine_address || leg.quote.origineAddress ||
        `Posizione (${leg.o.lat.toFixed(4)}, ${leg.o.lon.toFixed(4)})`;
      const destinazioneAddress = leg.d.indirizzo || leg.quote.destinazione_address || leg.quote.destinazioneAddress ||
        `Destinazione (${leg.d.lat.toFixed(4)}, ${leg.d.lon.toFixed(4)})`;
      const inserted = await client.query(
        `INSERT INTO pending (
           veicolo_id, cliente_id, start_datetime, posti_richiesti, tipo_corsa, prezzo,
           distanza, durata, expires_at, origine, destinazione, stato, payment_intent_id,
           request_id, origine_address, destinazione_address, corsa_id,
           start_offset, end_offset, start_index_polyline, end_index_polyline, tratta_id,
           ar_group_id, ar_tratta, ar_vincolata, prezzo_riempimento_concordato,base_condivisa_riempimento,percentuale_condivisa_riempimento
         ) VALUES (
           $1,$2,$3,$4,$24,$5,$6,($7::numeric * INTERVAL '1 minute'),$8,
           ST_SetSRID(ST_MakePoint($9,$10),4326),
           ST_SetSRID(ST_MakePoint($11,$12),4326),
           'pending',$13,$14,$15,$16,$25,$17,$18,$19,$20,$26,$21,$22,TRUE,$23,$27,$28
         ) RETURNING id`,
        [Number(leg.quote.veicolo_id), req.user.id, leg.when, leg.count,
         leg.cents / 100, leg.distanza, leg.durata, expiresAt,
         leg.o.lon, leg.o.lat, leg.d.lon, leg.d.lat, intent.id, requestId,
         origineAddress, destinazioneAddress, startOffset, endOffset,
         startIndex, endIndex, groupId, leg.item.ar_tratta, !shared,type,leg.corsaId,leg.trattaId,leg.newShared?leg.quote.baseCondivisaRiempimento??null:null,leg.newShared?leg.quote.percentualeCondivisaRiempimento??null:null]
      );
      rows.push({ ar_tratta: leg.item.ar_tratta, pending_id: inserted.rows[0].id,
        requestId, prezzo: leg.cents / 100, clientSecret: intent.client_secret });
    }
    const { transitionArGroup } = await import('../services/booking/ar-coordinator.service.js');
    await transitionArGroup(client, groupId, 'preparazione', 'in_autorizzazione', req.user.id);
    await client.query('COMMIT');
    committed = true;
    transaction = false;
    return res.json({ ar_group_id: groupId, stato: 'in_autorizzazione',
      expires_at: expiresAt, tratte: rows,
      confermata: false, cattura_abilitata: false });
  } catch (err) {
    if (transaction && client) {
      try { await client.query('ROLLBACK'); } catch (e) { console.error('[AR ROLLBACK]', e); }
    }
    if (!committed) {
      for (const intent of intents) {
        try { await stripe.paymentIntents.cancel(intent.id); }
        catch (e) { console.error('[AR STRIPE COMPENSATION]', intent.id, e.message); }
      }
    }
    console.error('[AR PAYMENT-INTENTS]', groupId, err);
    return res.status(err.status || 500).json({ code: err.code || 'AR_CHECKOUT_ERROR',
      error: err.status ? err.message : 'Checkout A/R non riuscito', preparationNotStarted:!stripeStarted });
  } finally {
    if (client) client.release();
  }
});


// Both callers hold the customer row lock until commit, including Stripe preparation.
async function rejectDuplicate(client, customer, pixel, when, count, ar = false) {
  if (pixel.livello_popbus) {
    const args=[customer,when,count,pixel.origine_nodo_territoriale_id,pixel.destinazione_nodo_territoriale_id];
    const duplicate=await client.query(`SELECT 1 FROM public.richieste_pop_bus
        WHERE cliente_id=$1 AND start_datetime=$2 AND posti_richiesti=$3
        AND origine_nodo_territoriale_id=$4 AND destinazione_nodo_territoriale_id=$5
        AND stato='in_attesa' AND stato_territoriale<>'scaduto'
      UNION ALL SELECT 1 FROM public.ar_gruppi g CROSS JOIN LATERAL jsonb_array_elements(g.popbus_checkout) leg
        WHERE cliente_id=$1 AND stato='in_autorizzazione' AND expires_at>now()
        AND (leg->>'when')::timestamptz=$2 AND (leg->>'count')::int=$3
        AND (leg->'pixel'->>'origine_nodo_territoriale_id')::bigint=$4
        AND (leg->'pixel'->>'destinazione_nodo_territoriale_id')::bigint=$5 LIMIT 1`,args);
    if (duplicate.rows.length) throw Object.assign(new Error('Richiesta già in attesa'),{status:409});
    return;
  }
  const values = [customer, when, count, pixel.origine_fermata_id, pixel.destinazione_fermata_id];
  if (!values[3] || !values[4]) throw Object.assign(new Error('Coppia fermate mancante'), {status:409});
  const existing = await client.query(`
    SELECT 1 FROM public.richieste_pop_bus WHERE cliente_id=$1 AND start_datetime=$2
      AND posti_richiesti=$3 AND origine_fermata_id=$4 AND destinazione_fermata_id=$5
      AND stato='in_attesa' AND stato_territoriale<>'scaduto' LIMIT 1`, values);
  if (existing.rows.length) throw Object.assign(new Error('Richiesta già in attesa'), {status:409});
  if (!ar) return;
  const staged = await client.query(`
    SELECT 1 FROM public.ar_gruppi g CROSS JOIN LATERAL jsonb_array_elements(g.popbus_checkout) leg
    WHERE cliente_id=$1 AND stato='in_autorizzazione' AND expires_at>now()
      AND (leg->>'when')::timestamptz=$2 AND (leg->>'count')::int=$3
      AND leg->'pixel'->>'origine_fermata_id'=$4 AND leg->'pixel'->>'destinazione_fermata_id'=$5 LIMIT 1`, values);
  if (staged.rows.length) throw Object.assign(new Error('Autorizzazione già avviata'), {status:409});
}

function popbusArCheckoutEnabled() {
  if (process.env.POPBUS_AR_CHECKOUT_ENABLED !== 'true') return false;
  const key = process.env.STRIPE_SECRET_KEY ?? '';
  if (key.startsWith('sk_test_')) return true;
  return key.startsWith('sk_live_') &&
    process.env.POPBUS_AR_LIVE_CHECKOUT_ENABLED === 'true' &&
    process.env.POPBUS_AR_FINALIZATION_ENABLED === 'true';
}


/** Wallet checkout extended, intentionally TEST-only. No operational ride is published here. */
router.get('/wallet/extended/capabilities', (req,res)=>{
 res.set('Cache-Control','no-store');
 const mode=operationalMode()??'TEST';return res.json({enabled:mode==='LIVE'?liveCheckoutEnabled():walletExtendedTestEnabled(),mode,operativa:operationalMode()!==null,...(mode==='LIVE'?{scopes:liveScopes()}:{})});
});
router.post('/wallet/extended/prepare',authMiddleware,async(req,res)=>{
 res.set('Cache-Control','no-store');
 try{
  const result=await prepareExtendedWallet(pool,{
    userId:Number(req.user.id),key:req.get('Idempotency-Key'),body:req.body,
    quoteLegs:async({type,ar,tratte})=>{
      const output=[];
      for(const leg of tratte){
        const selected=leg.slot;
        const o=puntoDesiderato(selected.origine,null,'origine'),d=puntoDesiderato(selected.destinazione,null,'destinazione');
        const count=Number(selected.posti_richiesti),when=selected.start_datetime;
        if(o.lat===d.lat&&o.lon===d.lon||new Date(when)<=new Date())throw Object.assign(Error('WALLET_EXTENDED_COORD_DATE_INVALID'),{status:400});
        const isPop=type==='popbus';
        if(isPop&&(selected.evento_id!=null||req.body.evento_id!=null||!isCatalogoSlot(selected.id)||leg.punti_da_confermare!==true))throw Object.assign(Error('WALLET_EXTENDED_POPBUS_SCOPE'),{status:409});
        const results=await cercaSlotUltra({coord:{lat:o.lat,lon:o.lon},coordDest:{lat:d.lat,lon:d.lon},posti_richiesti:count,start_datetime:when, ...(isPop?{livelli_v3:true,punti_da_confermare:true}:{})},isPop?{prenotazioneCatalogo:catalogoBookingEnabled()&&isCatalogoSlot(selected.id)}:undefined);
        const quote=results.find(q=>String(q.id)===String(selected.id)&&(q.tipo!=='condivisa'||(selected.tratta_id!=null&&String(q.tratta_id)===String(selected.tratta_id))));
        if(!quote)throw Object.assign(Error('WALLET_EXTENDED_QUOTE_CHANGED'),{status:409});
        const sharedNew=type==='condivisa'&&quote.tipo==='privata'&&String(quote.id).startsWith('priv_');
        const sharedExisting=type==='condivisa'&&quote.tipo==='condivisa'&&quote.modello_a===true;
        if(isPop?!isL2WalletQuote(quote):isPopbusSlot(quote)||(type==='privata'?(quote.tipo!=='privata'||!String(quote.id).startsWith('priv_')):!sharedNew&&!sharedExisting))
          throw Object.assign(Error('WALLET_EXTENDED_TYPE_INVALID'),{status:409});
        const amount=sharedNew?quote.prezzo_prima_condivisa:quote.prezzo;
        const cents=Math.round(Number(amount)*100),max=isPop?Math.round(Number(quote.prezzo_massimo_popbus??quote.prezzo)*100):cents;
        if(amount==null||amount===''||!Number.isSafeInteger(cents)||cents<50||!Number.isSafeInteger(max)||max<cents||leg.prezzo_cents!==cents||(isPop&&leg.massimo_cents!==max))throw Object.assign(Error('WALLET_EXTENDED_REQUOTE_REQUIRED'),{status:409});
        const resolvedDeadline=isPop?resolveConfirmationDeadline(when,leg.scadenza_conferma_ore):null;const deadline=resolvedDeadline?.deadline??null;
        const corsaId=sharedExisting?Number(quote.corsa_id??quote.id):null,trattaId=sharedExisting?Number(quote.tratta_id):null;
        const startOffset=quote.startOffset??quote.start_offset??null,endOffset=quote.endOffset??quote.end_offset??null;
        if(!isPop&&(!Number.isSafeInteger(Number(quote.veicolo_id))||Number(quote.veicolo_id)<1))throw Object.assign(Error('WALLET_EXTENDED_VEHICLE_INVALID'),{status:409});
        if(sharedExisting&&(!Number.isSafeInteger(corsaId)||corsaId<1||!Number.isSafeInteger(trattaId)||trattaId<1||startOffset==null||endOffset==null||!Number.isFinite(Number(startOffset))||!Number.isFinite(Number(endOffset))||Number(startOffset)<0||Number(endOffset)<=Number(startOffset)))throw Object.assign(Error('WALLET_EXTENDED_SEGMENT_INVALID'),{status:409});
        output.push({leg,quote,o,d,count,when,cents,max,deadline,deadlineHours:resolvedDeadline?.hours??null,sharedNew,sharedExisting,corsaId,trattaId,startOffset,endOffset});
      }
      if(ar&&output[0].trattaId!=null&&output[0].trattaId===output[1].trattaId)throw Object.assign(Error('WALLET_EXTENDED_SEGMENT_DUPLICATE'),{status:409});
      return output;
    },
    validateInTx:async(client,{type,quotes})=>{
      const approved=await verificaDomanda(client, quotes.map(x=>x.quote), assertCommercialBooking);
      const data=[];
      for(let i=0;i<quotes.length;i++){
        const x=quotes[i],q=x.quote;
        if(x.sharedExisting){
          const check=await client.query("SELECT t.id,t.stato_temporale FROM public.corse_tratte t JOIN public.corse c ON c.id=t.corsa_id WHERE t.id=$1 AND t.corsa_id=$2 AND c.veicolo_id=$3 AND c.tipo_corsa='condivisa' AND c.stato='prenotabile' AND ((t.stato_temporale='programmato' AND t.partenza_prevista IS NOT NULL) OR (t.direzione='ritorno' AND t.stato_temporale='flessibile' AND t.partenza_prevista IS NULL AND t.prima_prenotazione_id IS NULL)) FOR SHARE OF t,c",[x.trattaId,x.corsaId,q.veicolo_id]);
          if(check.rowCount!==1||(q.stato_temporale!=null&&q.stato_temporale!==check.rows[0].stato_temporale))throw Object.assign(Error('WALLET_EXTENDED_SEGMENT_UNAVAILABLE'),{status:409});
        }
        let pixel=null,pickup=x.o,dropoff=x.d;
        if(type==='popbus'){
          pixel=await validatePixelStops(client,{...q,veicoli_pool_ids:approved[i]},q);
          if(pixel.livello_popbus!=='L2'||!pixel.fermate_catalogo||x.leg.punti_da_confermare!==true||x.leg.origine_fermata_id!=null||x.leg.destinazione_fermata_id!=null)throw Object.assign(Error('WALLET_EXTENDED_POPBUS_POINTS_INVALID'),{status:409});
          await rejectDuplicate(client,req.user.id,pixel,x.when,x.count,true);
          pickup=puntoDesiderato(pixel.fermate_catalogo.salita,null,'salita');dropoff=puntoDesiderato(pixel.fermate_catalogo.discesa,null,'discesa');
          if(pickup.lat===dropoff.lat&&pickup.lon===dropoff.lon)throw Object.assign(Error('WALLET_EXTENDED_POINTS_INVALID'),{status:409});
        }
        data.push({ar_tratta:x.leg.ar_tratta,quoteId:String(q.id),tipo:type,when:x.when,count:x.count,prezzo_cents:x.cents,massimo_cents:x.max,deadline:x.deadline,
         pickup,dropoff,richiestaOrigine:x.o,richiestaDestinazione:x.d,deadlineHours:x.deadlineHours,baseCondivisa:q.baseCondivisaRiempimento??null,percentualeCondivisa:q.percentualeCondivisaRiempimento??null,veicoloId:q.veicolo_id??null,corsaId:x.corsaId,trattaId:x.trattaId,startOffset:x.startOffset,endOffset:x.endOffset,
         startIndex:q.start_index_polyline??q.startIndexPolyline??null,endIndex:q.end_index_polyline??q.endIndexPolyline??null,
         distanzaKm:q.distanzaKm??(q.distanza_metri!=null?Number(q.distanza_metri)/1000:q.distanza),durataMinuti:q.durata_minuti??q.durataMinuti,classe:q.classe??null,pixel});
      }
      if(data.some(x=>type!=='popbus'&&(!Number.isFinite(Number(x.distanzaKm))||Number(x.distanzaKm)<=0||!Number.isFinite(Number(x.durataMinuti))||Number(x.durataMinuti)<=0)))throw Object.assign(Error('WALLET_EXTENDED_ROUTE_INVALID'),{status:409});
      return data;
    }
  });
  return res.json(result);
 }catch(e){const code=e.code??e.message??'WALLET_EXTENDED_ERROR';const known=/^(WALLET_|BOOKING_IDEMPOTENCY_|AR_)/.test(code);
  console.error('[WALLET EXTENDED CHECKOUT]',known?code:e.name);return res.status(e.status??(known?409:503)).json({code:known?code:'WALLET_EXTENDED_RECONCILIATION_REQUIRED',error:known?code:'Esito da verificare. Non avviare un nuovo pagamento.'});}
});
router.get('/wallet/extended/status/:key',authMiddleware,async(req,res)=>{
 try{return res.json(await extendedWalletStatus(pool,{userId:Number(req.user.id),key:req.params.key}));}catch(e){return res.status(e.status??503).json({code:e.code??'WALLET_EXTENDED_STATUS_ERROR'});}
});
router.post('/wallet/extended/cancel/:key',authMiddleware,async(req,res)=>{
 try{return res.json(await extendedWalletStatus(pool,{userId:Number(req.user.id),key:req.params.key,cancel:true}));}catch(e){return res.status(e.status??503).json({code:e.code??'WALLET_EXTENDED_CANCEL_ERROR'});}
});

router.post('/ar/popbus/payment-intents', authMiddleware, requireLaunch('STRIPE_BOOKING_ENABLED','AR_BOOKING_ENABLED','POPBUS_BOOKING_ENABLED'), async (req, res) => {
  if (req.body?.usaWallet) return res.status(409).json({code:'AR_WALLET_NOT_READY',error:'Wallet A/R non abilitato',preparationNotStarted:true});
  if (!popbusArCheckoutEnabled()) return res.status(503).json({ code: 'AR_CHECKOUT_DISABLED', error:'Checkout PopBus A/R non disponibile' });
  const input = req.body?.tratte;
  if (!Array.isArray(input) || input.length !== 2 ||
      input[0]?.ar_tratta !== 'andata' || input[1]?.ar_tratta !== 'ritorno') {
    return res.status(400).json({ error: 'Servono andata e ritorno in ordine' });
  }
  const groupId = uuidv4();
  const intents = [];
  let stripeStarted=false;
  let client;
  try {
    const legs = [];
    for (const leg of input) {
      const slot = leg.slot;
      const count = slot?.posti_richiesti;
      const when = slot?.start_datetime;
      if (!Number.isSafeInteger(count) || count <= 0 || !String(slot?.id).startsWith('virtual_pop_')) {
        throw Object.assign(new Error('Seleziona un PopBus in formazione per entrambe le tratte'), { status: 400 });
      }
      const deadline = resolveConfirmationDeadline(when, leg.scadenza_conferma_ore);
      const o = puntoDesiderato(slot.origine, null, 'origine della ricerca');
      const d = puntoDesiderato(slot.destinazione, null, 'destinazione della ricerca');
      const results = await cercaSlotUltra({
        coord: { lat: o.lat, lon: o.lon }, coordDest: { lat: d.lat, lon: d.lon },
        start_datetime: when, posti_richiesti: count,
        evento_id: req.body?.evento_id ?? slot.evento_id, evento_tratta: leg.ar_tratta, ritorno_evento_confermato:leg.ritorno_evento_confermato, livelli_v3:leg.livelli_v3===true, punti_da_confermare: leg.punti_da_confermare === true
      }, { prenotazioneCatalogo: catalogoBookingEnabled() && isCatalogoSlot(slot.id) });
      const quote = results.find(item => item.id === slot.id && isPopbusSlot(item));
      const cents = Math.round(Number(quote?.prezzo) * 100);
      if (!quote || quote.corsa_id != null || !Number.isSafeInteger(cents) || cents < 50 ||
          leg.prezzo_cents !== cents || (quote.prezzo_massimo_popbus != null && quote.prezzo_massimo_popbus !== leg.prezzo_massimo_popbus)) {
        throw Object.assign(new Error('La quotazione PopBus è cambiata: ripeti la ricerca'), { status: 409 });
      }
      legs.push({ leg, quote, when, count, deadline, cents });
    }
    if (legs[0].count !== legs[1].count || new Date(legs[0].when) >= new Date(legs[1].when)) {
      throw Object.assign(new Error('Verifica l’ordine delle partenze e il numero dei passeggeri'), { status: 400 });
    }
    client = await pool.connect();
    await client.query('BEGIN');
    await lockCommercialAccountTx(client,req.user.id);
    const approvedPools = await verificaDomanda(client, legs.map(x => x.quote), assertCommercialBooking);
    legs.forEach((x,i) => { x.quote = {...x.quote, veicoli_pool_ids: approvedPools[i]}; });
    const staged = [];
    for (const { leg, quote, when, count, deadline, cents } of legs) {
      const pixel = await validatePixelStops(client, quote, quote);
      if (pixel.stato_territoriale && pixel.stato_territoriale !== 'validato' && leg.punti_da_confermare !== true) {
        throw Object.assign(new Error('Conferma i punti provvisori per questa tratta'), {status:409});
      }
      await rejectDuplicate(client, req.user.id, pixel, when, count, true);
      const pair = pixel.fermate_catalogo;
      if (pixel.livello_popbus && (leg.origine_fermata_id!=null || leg.destinazione_fermata_id!=null)) {
        throw Object.assign(new Error('Selezione non valida'),{status:409});
      }
      if (!pixel.livello_popbus && pair && (String(leg.origine_fermata_id) !== String(pair.salita.id) ||
                   String(leg.destinazione_fermata_id) !== String(pair.discesa.id))) {
        throw Object.assign(new Error('Le fermate quotate sono cambiate: ripeti la ricerca'), { status: 409 });
      }
      const pickup = puntoDesiderato(pair?.salita ?? leg.origineDesiderata ?? pixel.raccolta_popbus, null, 'salita');
      const raccolta = pixel.raccolta_popbus;
      if (!pair && leg.origineDesiderata && raccolta && (pickup.lat !== raccolta.lat || pickup.lon !== raccolta.lon)) {
        pixel.origine_fermata_id = null;
        delete pixel.raccolta_popbus;
      }
      const dropoff = puntoDesiderato(pair?.discesa ?? leg.destinazioneDesiderata, null, 'discesa');
      if (pickup.lat === dropoff.lat && pickup.lon === dropoff.lon) {
        throw Object.assign(new Error('Salita e discesa devono essere distinte'), { status: 400 });
      }
      staged.push({
        ar_tratta: leg.ar_tratta, evento_id: quote.evento_id, pickup, dropoff, when, count, deadline, cents,
        classe: quote.classe || 'STANDARD', pixel, requestId: uuidv4()
      });
    }
    const expiresAt = new Date(Math.min(Date.now() + 30 * 60000, ...legs.map(x => Date.parse(x.deadline.deadline))));
    for (const leg of staged) {
      stripeStarted=true;
      const intent = await stripe.paymentIntents.create({
        amount: leg.cents, currency: 'eur', capture_method: 'manual',
        metadata: { tipo: 'popbus', requestId: leg.requestId, clienteId: String(req.user.id),
          ar_group_id: groupId, ar_tratta: leg.ar_tratta, ar_vincolata: 'true' }
      }, { idempotencyKey: `turentu-ar-${groupId}-${leg.ar_tratta}` });
      intents.push(intent);
      leg.payment_intent_id = intent.id;
    }
    await client.query(
      `INSERT INTO public.ar_gruppi
       (id, cliente_id, stato, expires_at, andata_tipo, ritorno_tipo, prezzo_andata_cents,
        prezzo_ritorno_cents, payment_intent_andata, payment_intent_ritorno, popbus_checkout)
       VALUES ($1,$2,'in_autorizzazione',$3,'popbus','popbus',$4,$5,$6,$7,$8::jsonb)`,
      [groupId, req.user.id, expiresAt, staged[0].cents, staged[1].cents,
        intents[0].id, intents[1].id, JSON.stringify(staged)]
    );
    await client.query('COMMIT');
    return res.json({ ar_group_id: groupId, stato: 'in_autorizzazione', expires_at: expiresAt,
      confermata: false, cattura_abilitata: false, tratte: staged.map((leg, i) => ({
        ar_tratta: leg.ar_tratta, stato_territoriale: leg.pixel.stato_territoriale ?? 'validato', requestId: leg.requestId, prezzo: leg.cents / 100,
        clientSecret: intents[i].client_secret
      })) });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(console.error);
    for (const intent of intents) {
      await stripe.paymentIntents.cancel(intent.id).catch(console.error);
    }
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Preparazione PopBus A/R non riuscita', preparationNotStarted:!stripeStarted });
  } finally {
    client?.release();
  }
});

function snapshotTerritorio(pixel) {
  return pixel.fermate_catalogo ? JSON.stringify(pixel.fermate_catalogo) : null;
}

async function publishPopbusAr(client, group, groupId) {
  const blocked = group.popbus_checkout.some(l => l.pixel.stato_territoriale && l.pixel.stato_territoriale !== 'validato');
  for (const leg of group.popbus_checkout) {
    const { pickup, dropoff, pixel, deadline } = leg;
    await client.query(
      `INSERT INTO public.richieste_pop_bus
       (cliente_id, origine, destinazione, start_datetime, posti_richiesti, stato,
        start_node_id, end_node_id, classe, origine_address, destinazione_address, prezzo,
        payment_intent_id, request_id, origine_nodo_territoriale_id, destinazione_nodo_territoriale_id,
        origine_fermata_id, destinazione_fermata_id, scadenza_conferma_ore, conferma_entro,
        prezzo_massimo_autorizzato, ar_group_id, ar_tratta, ar_vincolata, origine_richiesta, stato_territoriale, territorio_snapshot, evento_id)
       VALUES ($1, ST_SetSRID(ST_MakePoint($2,$3),4326), ST_SetSRID(ST_MakePoint($4,$5),4326),
        $6,$7,'in_attesa',$8,$9,$10,$11,$12,$13,$14,$15,$8,$9,$16,$17,$18,$19,$13,$20,$21,TRUE,$22::jsonb,$23,$24::jsonb,$25)`,
      [group.cliente_id, pickup.lon, pickup.lat, dropoff.lon, dropoff.lat, leg.when, leg.count,
        pixel.origine_nodo_territoriale_id, pixel.destinazione_nodo_territoriale_id, leg.classe,
        pixel.fermate_catalogo?.salita.nome ?? pixel.raccolta_popbus?.nome ?? pickup.indirizzo,
        pixel.fermate_catalogo?.discesa.nome ?? dropoff.indirizzo, leg.cents / 100,
        leg.payment_intent_id, leg.requestId, pixel.origine_fermata_id, pixel.destinazione_fermata_id,
        deadline.hours, deadline.deadline, groupId, leg.ar_tratta,
        leg.evento_id ? JSON.stringify({evento_id:leg.evento_id, evento_tratta:leg.ar_tratta}) : null,
        blocked ? (pixel.stato_territoriale === 'provvisorio' ? 'provvisorio' : 'parziale') : 'validato',
        blocked ? snapshotTerritorio(pixel) : null, leg.evento_id ?? null]
    );
  }
  await client.query('UPDATE public.ar_gruppi SET expires_at = $2, popbus_checkout = NULL WHERE id = $1',
    [groupId, new Date(Math.min(...group.popbus_checkout.map(leg => Date.parse(leg.deadline.deadline))))]);
}

router.post(['/ar/:groupId/cancel-popbus', '/ar/:groupId/cancel-private', '/ar/:groupId/cancel-shared'], authMiddleware, async (req, res) => {
  const groupId = req.params.groupId;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(groupId)) return res.sendStatus(400);
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { getArGroupForUpdate, transitionArGroup } = await import('../services/booking/ar-coordinator.service.js');
    const group = await getArGroupForUpdate(client, groupId, req.user.id);
    if((await client.query("SELECT 1 FROM public.ar_pagamenti WHERE ar_group_id=$1 AND metodo='wallet'",[groupId])).rowCount)throw Object.assign(Error('WALLET_EXTENDED_USE_WALLET_ENDPOINT'),{status:409,code:'WALLET_EXTENDED_USE_WALLET_ENDPOINT'});
    const tipo = req.path.endsWith('/cancel-private') ? 'privata' : req.path.endsWith('/cancel-shared') ? 'condivisa' : 'popbus';
    if (group.andata_tipo !== tipo || group.ritorno_tipo !== tipo) {
      throw Object.assign(new Error('Tipo di checkout A/R non compatibile'), { status: 409 });
    }
    if (group.stato === 'annullato') {
      await client.query('COMMIT');
      return res.json({ stato: 'annullato' });
    }
    const annullabile = group.stato === 'in_autorizzazione' ||
      (tipo !== 'popbus' && group.stato === 'autorizzato');
    if (!annullabile || (tipo === 'popbus' && !Array.isArray(group.popbus_checkout))) {
      throw Object.assign(new Error('Questo checkout non è più annullabile'), { status: 409 });
    }
    const legs = tipo === 'popbus' ? group.popbus_checkout : (await client.query(
      `SELECT ar_tratta, payment_intent_id, tipo_corsa, prezzo FROM public.pending
       WHERE ar_group_id = $1 AND cliente_id = $2 AND ar_vincolata IS TRUE
       ORDER BY id FOR UPDATE`, [groupId, req.user.id]
    )).rows;
    if (legs.length !== 2 || new Set(legs.map(leg => leg.payment_intent_id)).size !== 2 ||
        !legs.some(leg => leg.ar_tratta === 'andata') || !legs.some(leg => leg.ar_tratta === 'ritorno')) {
      throw Object.assign(new Error('Coppia A/R incompleta'), { status: 409 });
    }
    const intents = await Promise.all(legs.map(leg => stripe.paymentIntents.retrieve(leg.payment_intent_id)));
    if (intents.some((intent, index) => intent.capture_method !== 'manual' ||
        intent.metadata?.ar_group_id !== groupId || intent.metadata?.ar_tratta !== legs[index].ar_tratta ||
        intent.metadata?.clienteId !== String(req.user.id) || intent.status === 'succeeded' ||
        (tipo==='condivisa'&&(intent.livemode!==false||intent.metadata?.tipo!=='condivisa'||legs[index].tipo_corsa!=='condivisa'||intent.amount!==Number(group['prezzo_'+legs[index].ar_tratta+'_cents'])||Math.round(Number(legs[index].prezzo)*100)!==intent.amount)))) {
      throw Object.assign(new Error('Preautorizzazioni A/R non annullabili'), { status: 409 });
    }
    await transitionArGroup(client, groupId, group.stato, 'annullamento_richiesto', req.user.id);
    for (const intent of intents) {
      if (intent.status !== 'canceled') await stripe.paymentIntents.cancel(intent.id);
    }
    await transitionArGroup(client, groupId, 'annullamento_richiesto', 'annullato', req.user.id);
    await client.query('UPDATE public.ar_gruppi SET popbus_checkout = NULL WHERE id = $1', [groupId]);
    await client.query('COMMIT');
    return res.json({ stato: 'annullato' });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(console.error);
    return res.status(err.status || 502).json({ error: err.status ? err.message : 'Annullamento non completato: riprova' });
  } finally {
    client?.release();
  }
});

// Verifica coordinata delle preautorizzazioni.
router.post('/ar/:groupId/verify-authorization', authMiddleware, async (req, res) => {
  const groupId = req.params.groupId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId)) {
    return res.status(400).json({ code: 'AR_INVALID_GROUP' });
  }
  let client;
  let transaction = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN'); transaction = true;
    const { getArGroupForUpdate, transitionArGroup } =
      await import('../services/booking/ar-coordinator.service.js');
    const group = await getArGroupForUpdate(client, groupId, req.user.id);
    if((await client.query("SELECT 1 FROM public.ar_pagamenti WHERE ar_group_id=$1 AND metodo='wallet'",[groupId])).rowCount)throw Object.assign(Error('WALLET_EXTENDED_USE_WALLET_ENDPOINT'),{status:409,code:'WALLET_EXTENDED_USE_WALLET_ENDPOINT'});
    if (group.stato === 'autorizzato') {
      await client.query('COMMIT'); transaction = false;
      return res.json({
        ar_group_id: groupId,
        stato: 'autorizzato',
        tratte: ['andata', 'ritorno'].map(ar_tratta => ({ ar_tratta, autorizzata: true })),
        confermata: false,
        cattura_abilitata: false
      });
    }
    if (group.stato !== 'in_autorizzazione' || new Date(group.expires_at).getTime() <= Date.now()) {
      throw Object.assign(new Error('Gruppo A/R non autorizzabile o scaduto'), { status: 409 });
    }
    const pending = await client.query(
      `SELECT ar_tratta, payment_intent_id, prezzo AS importo, tipo_corsa
       FROM public.pending
       WHERE ar_group_id=$1 AND cliente_id=$2 AND ar_vincolata=TRUE
       ORDER BY id FOR UPDATE`,
      [groupId, req.user.id]
    );
    const popbus = await client.query(
      `SELECT ar_tratta, payment_intent_id, prezzo_massimo_autorizzato AS importo
       FROM public.richieste_pop_bus
       WHERE ar_group_id=$1 AND cliente_id=$2 AND ar_vincolata=TRUE
       ORDER BY id FOR UPDATE`,
      [groupId, req.user.id]
    );
    const staged = group.popbus_checkout;
    const legs = staged ? staged.map(leg => ({ ...leg, importo: leg.cents / 100 })) :
      [...pending.rows, ...popbus.rows];
    if ((pending.rows.length && popbus.rows.length) ||
        (staged && (pending.rows.length || popbus.rows.length)) || legs.length !== 2 ||
        new Set(legs.map(leg => leg.payment_intent_id)).size !== 2 ||
        legs.some(leg => !leg.payment_intent_id ||
          !Number.isSafeInteger(Math.round(Number(leg.importo) * 100)) || Number(leg.importo) <= 0) ||
        !legs.some(x => x.ar_tratta === 'andata') || !legs.some(x => x.ar_tratta === 'ritorno')) {
      throw Object.assign(new Error('Coppia A/R incompleta o incoerente'), { status: 409 });
    }
    const statuses = [];
    for (const leg of legs) {
      const intent = await stripe.paymentIntents.retrieve(leg.payment_intent_id);
      const cents = Math.round(Number(leg.importo) * 100);
      const valid = intent.status === 'requires_capture' && intent.capture_method === 'manual' &&
        intent.currency === 'eur' && intent.amount_capturable >= cents &&
        intent.amount === cents && intent.metadata?.ar_group_id === groupId &&
        intent.metadata?.ar_tratta === leg.ar_tratta &&
        intent.metadata?.clienteId === String(req.user.id) &&
        (group.andata_tipo!=='condivisa'||(group.ritorno_tipo==='condivisa'&&leg.tipo_corsa==='condivisa'&&intent.livemode===false&&intent.metadata?.tipo==='condivisa'&&cents===Number(group['prezzo_'+leg.ar_tratta+'_cents'])));
      statuses.push({ ar_tratta: leg.ar_tratta, autorizzata: valid });
    }
    if (statuses.every(x => x.autorizzata)) {
      await transitionArGroup(client, groupId, 'in_autorizzazione', 'autorizzato', req.user.id);
      if (staged) await publishPopbusAr(client, group, groupId);
    }
    await client.query('COMMIT'); transaction = false;
    return res.json({ ar_group_id: groupId,
      stato: statuses.every(x => x.autorizzata) ? 'autorizzato' : 'in_autorizzazione',
      tratte: statuses, confermata: false, cattura_abilitata: false });
  } catch (err) {
    if (transaction && client) {
      try { await client.query('ROLLBACK'); } catch (e) { console.error('[AR VERIFY ROLLBACK]', e); }
    }
    console.error('[AR VERIFY]', groupId, err);
    return res.status(err.status || 500).json({ code: 'AR_VERIFY_ERROR',
      error: err.status ? err.message : 'Verifica autorizzazioni non riuscita' });
  } finally { if (client) client.release(); }
});

// Accettazione NCC provvisoria. Di default esegue soltanto la diagnostica.
router.post('/ar/:groupId/accept', authMiddleware, async (req, res) => {
  const groupId = req.params.groupId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId)) {
    return res.status(400).json({ code: 'AR_INVALID_GROUP' });
  }
  const operatoreId = Number(req.user?.id);
  if (!Number.isSafeInteger(operatoreId) || operatoreId <= 0) {
    return res.status(403).json({ code: 'AR_OPERATOR_UNAUTHORIZED' });
  }
  const rollbackOnly = process.env.PRIVATE_AR_PROVISIONAL_TEST_ENABLED !== 'true' ||
    process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_') !== true;
  try {
    const { coordinaAccettazioneProvvisoriaNccAR } =
      await import('../services/booking/ar-ncc-acceptance-coordinator.service.js');
    const risultato = await coordinaAccettazioneProvvisoriaNccAR({
      arGroupId: groupId,
      operatoreId,
      rollbackOnly
    });
    return res.status(rollbackOnly ? 200 : 202).json({
      ...risultato,
      diagnostica: rollbackOnly
    });
  } catch (err) {
    console.error('[AR NCC ACCEPT]', groupId, err);
    return res.status(409).json({
      code: rollbackOnly ? 'AR_NCC_ACCEPT_DIAGNOSTIC_FAILED' : 'AR_NCC_PROVISIONAL_ACCEPT_FAILED',
      diagnostica: rollbackOnly,
      rollbackOnly,
      statoPersistito: false,
      confermata: false,
      catturaStripeAbilitata: false
    });
  }
});

export default router;