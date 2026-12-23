
import {
  parseRechargeAmount,
  prepareWalletRechargeTx,
  bindWalletRechargeIntentTx
} from '../services/payments/wallet-recharge-lifecycle.service.js';

// PRODUCTION_WALLET_V1
import {runTransactionWithRetry,isRetryableTransactionError}
  from '../services/payments/transaction-retry.service.js';
import {classifyWalletRegistryError}
  from '../services/payments/wallet-reconciliation.service.js';
import { getWalletBalance } from '../services/payments/wallet-balance.service.js';
import { creditWalletRecharge } from '../services/payments/wallet-recharge.service.js';
import {assertLaunchEnabled,requireLaunch} from '../services/production-guard/commercial-launch.service.js';
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { pool } from '../db/db.js';
import { v4 as uuidv4 } from 'uuid';
import { upsertPrenotazione } from '../services/search/search.cache.js';
import { notifyUser } from '../services/notifications/notification.service.js'; 
import Stripe from 'stripe';
import { cercaSlotUltra } from '../services/search/search.service.js';
import { catalogoBookingEnabled, isCatalogoSlot } from '../services/search/search-catalogo-territoriale.service.js';
import { isPopbusSlot, validatePixelStops } from '../services/pixel/pixel.validation.service.js';

const router = express.Router();

// Inizializza Stripe con la tua chiave segreta presa dalle variabili d'ambiente
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// ======================= ROUTE GET SALDO =======================
router.get('/saldo', authMiddleware, async (req, res) => {
  try {
    const clienteId = req.user.id;
    
    // WALLET_BALANCE_API_V1897
    const balance = await getWalletBalance(pool,clienteId);
    return res.json({
      success: true,
      saldo_attuale: balance.availableCents / 100,
      saldo_contabile: balance.balanceCents / 100,
      saldo_riservato: balance.reservedCents / 100,
      saldo_disponibile: balance.availableCents / 100,
      integrita_saldo: !balance.overdrawn,
      currency: 'eur'
    });
  } catch (error) {
    console.error("❌ [WALLET-SALDO] Errore calcolo saldo da transazioni:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ======================= ROUTE INIZIALIZZAZIONE RICARICA (STRIPE) =======================

router.post('/ricarica/init', authMiddleware, async (req,res)=>{

  // WALLET_RECHARGE_INIT_V1

  res.set('Cache-Control','no-store');

  try{

    const userId=Number(req.user.id);

    const key=req.get('Idempotency-Key');

    const amountCents=parseRechargeAmount(
      req.body?.importo
    );

    const prepared=await runTransactionWithRetry(
      pool,
      client=>prepareWalletRechargeTx(client,{
        userId,
        key,
        amountCents
      })
    );

    const record=prepared.record;

    if(record.stato==='accreditata'){

      const balance=await getWalletBalance(
        pool,userId
      );

      return res.json({
        success:true,
        rechargeId:record.id,
        paymentIntentId:record.stripe_payment_intent,
        stato:'accreditata',
        alreadyCredited:true,
        importo:amountCents/100,
        saldo_disponibile:balance.availableCents/100
      });
    }

    if(
      ['annullata','rimborsata'].includes(record.stato)
    ){
      return res.status(409).json({
        success:false,
        code:'RECHARGE_ATTEMPT_CLOSED',
        stato:record.stato,
        rechargeId:record.id
      });
    }

    let intent;

    if(record.stripe_payment_intent){

      intent=await stripe.paymentIntents.retrieve(
        record.stripe_payment_intent
      );

    }else{

      // Non ricreare automaticamente un intento
      // oltre la finestra prudenziale di retry.

      const age=Date.now()-
        new Date(record.created_at).getTime();

      if(
        !Number.isFinite(age) ||
        age<0 ||
        age>=20*60*60*1000
      ){

        return res.status(409).json({
          success:false,
          code:'RECHARGE_RECONCILIATION_REQUIRED',
          rechargeId:record.id
        });
      }

      assertLaunchEnabled('WALLET_RECHARGE_ENABLED');

      intent=await stripe.paymentIntents.create({

        amount:amountCents,

        currency:'eur',

        metadata:{
          clienteId:String(userId),
          tipo:'RICARICA_WALLET',
          ricarica_id:String(record.id)
        },

        automatic_payment_methods:{
          enabled:true,
          allow_redirects:'never'
        }

      },{
        idempotencyKey:'turentu-recharge-v1-'+record.id
      });
    }

    const bound=await runTransactionWithRetry(
      pool,
      client=>bindWalletRechargeIntentTx(client,{
        userId,
        rechargeId:record.id,
        intent
      })
    );

    if(intent.status==='succeeded'){

      const result=await runTransactionWithRetry(
        pool,
        client=>creditWalletRecharge(
          client,intent,userId
        )
      );

      return res.json({
        success:true,
        rechargeId:record.id,
        paymentIntentId:intent.id,
        stato:'accreditata',
        alreadyCredited:true,
        importo:amountCents/100,
        saldo_disponibile:result.saldo_disponibile
      });
    }

    if(bound.stato==='accreditata'){

      const balance=await getWalletBalance(
        pool,userId
      );

      return res.json({
        success:true,
        rechargeId:record.id,
        paymentIntentId:intent.id,
        stato:'accreditata',
        alreadyCredited:true,
        importo:amountCents/100,
        saldo_disponibile:balance.availableCents/100
      });
    }

    if(intent.status==='canceled'){

      return res.status(409).json({
        success:false,
        code:'RECHARGE_CANCELED_REQUIRES_RECONCILIATION',
        rechargeId:record.id
      });
    }

    if(intent.status==='processing'){

      return res.status(409).json({
        success:false,
        code:'RECHARGE_PROCESSING',
        rechargeId:record.id
      });
    }

    if(
      ![
        'requires_payment_method',
        'requires_confirmation',
        'requires_action'
      ].includes(intent.status) ||
      typeof intent.client_secret!=='string'
    ){

      return res.status(409).json({
        success:false,
        code:'RECHARGE_RECONCILIATION_REQUIRED',
        rechargeId:record.id
      });
    }

    return res.json({
      success:true,
      rechargeId:record.id,
      paymentIntentId:intent.id,
      clientSecret:intent.client_secret,
      importo:amountCents/100,
      stato:'in_attesa',
      replay:prepared.replay
    });

  }catch(error){

    console.error(
      '[WALLET RECHARGE INIT V1]',
      error.code || error.type || 'UNKNOWN'
    );

    if(
      [400,403,404,409].includes(error.status)
    ){

      return res.status(error.status).json({
        success:false,
        code:error.code || 'RECHARGE_CONFLICT',
        error:'Richiesta di ricarica non completata'
      });
    }

    res.set('Retry-After','5');

    return res.status(503).json({
      success:false,
      code:'RECHARGE_RETRY_SAME_KEY',
      error:'Verificare il tentativo di ricarica precedente'
    });
  }
});

// ======================= ROUTE CONFERMA RICARICA (OPZIONALE MA UTILE) =======================
// Da chiamare dall'app mobile dopo che il pagamento con Stripe è andato a buon fine, 
// oppure puoi farlo gestire in automatico tramite i Webhook di Stripe.
router.post('/ricarica/conferma', authMiddleware, async (req,res) => {

  try {

    const {paymentIntentId}=req.body;

    if(typeof paymentIntentId!=='string' ||
       !paymentIntentId.startsWith('pi_')){

      return res.status(400).json({
        success:false,
        error:'Dati pagamento mancanti o non validi'
      });

    }

    // Stripe fuori dal retry transazionale.
    const intent=await stripe.paymentIntents.retrieve(
      paymentIntentId
    );

    const result=await runTransactionWithRetry(
      pool,
      client=>creditWalletRecharge(
        client,intent,req.user.id
      )
    );

    return res.json({
      success:true,
      message:'Ricarica accreditata con successo',
      nuovo_saldo:result.nuovo_saldo,
      saldo_contabile:result.saldo_contabile,
      saldo_riservato:result.saldo_riservato,
      saldo_disponibile:result.saldo_disponibile,
      integrita_saldo:result.integrita_saldo,
      alreadyCredited:result.alreadyCredited
    });

  } catch(error){

    console.error(
      '[WALLET RECHARGE]',
      error.code || error.message
    );

    const conflict=classifyWalletRegistryError(error);

    if(conflict){

      return res.status(409).json({
        success:false,
        code:conflict,
        error:'Pagamento da verificare'
      });

    }

    if(isRetryableTransactionError(error) ||
       error.message==='TRANSACTION_COMMIT_REQUIRES_RECONCILIATION'){

      res.set('Retry-After','5');

      return res.status(503).json({
        success:false,
        code:'WALLET_CONFIRMATION_RETRY',
        error:'Conferma temporaneamente non disponibile'
      });

    }

    const status=[400,403,409].includes(error.status)
      ?error.status:500;

    return res.status(status).json({
      success:false,
      error:status===500
        ?'Errore conferma ricarica'
        :error.message
    });

  }

});

// ======================= ROUTE PAGAMENTO WALLET =======================
router.post('/payment-wallet', authMiddleware, (req, res) => res.status(410).json({error:'Utilizzare il sistema di prenotazione aggiornato',code:'LEGACY_WALLET_DISABLED'}));

router.post('/payment-wallet', authMiddleware, async (req, res) => {
  const client = await pool.connect();
  const requestId = uuidv4();
  const expiresAt = new Date(Date.now() + 30 * 60000).toISOString(); 

  console.log(`👛 [WALLET-PAYMENT:${requestId}] Inizio flusso per user: ${req.user.id}`);
  console.log(`📥 [WALLET-PAYMENT:${requestId}] Payload ricevuto:`, JSON.stringify(req.body, null, 2));

  let transaction = false;
  try {
    const { type, prezzo, slots } = req.body;

    if (!Number.isFinite(Number(prezzo)) || Number(prezzo) <= 0 || Math.round(Number(prezzo) * 100) < 50) return res.status(400).json({ error: 'Prezzo non valido' });
    if (!Array.isArray(slots) || slots.length !== 1 || !slots[0] || typeof slots[0] !== 'object') return res.status(400).json({ error: 'Slots mancanti' });

    const clienteId = req.user.id;
    const sanitizedType = (type === 'condivisa' || type === 'riempimento') ? type : 'privata';
    const onlySlot = slots[0];
    const origin = req.body.searchOrigine ?? onlySlot.origine;
    const destination = req.body.searchDestinazione ?? onlySlot.destinazione;
    const validCoords = value => value && Number.isFinite(Number(value.lat)) && Number.isFinite(Number(value.lon)) &&
      Math.abs(Number(value.lat)) <= 90 && Math.abs(Number(value.lon)) <= 180 &&
      !(Number(value.lat) === 0 && Number(value.lon) === 0);
    if (!validCoords(origin) || !validCoords(destination) ||
        !Number.isInteger(Number(onlySlot.posti_richiesti)) || Number(onlySlot.posti_richiesti) <= 0 ||
        !onlySlot.start_datetime || !Number.isFinite(Date.parse(onlySlot.start_datetime)) ||
        new Date(onlySlot.start_datetime) <= new Date()) {
      return res.status(400).json({ error: 'Coordinate, passeggeri e data futura obbligatori' });
    }
    // PIXEL: valida tutti gli slot POPBUS prima di addebitare il wallet.
    const pixelBySlot = new Map();
    for (const slot of slots) {
      if (!isPopbusSlot(slot)) continue;
      const o = req.body.searchOrigine ?? slot.origine;
      const d = req.body.searchDestinazione ?? slot.destinazione;
      const fresh = await cercaSlotUltra({ coord: o, coordDest: d,
        posti_richiesti: Number(slot.posti_richiesti), start_datetime: slot.start_datetime }, {
          prenotazioneCatalogo: catalogoBookingEnabled() && isCatalogoSlot(slot.id)
        });
      const quotation = fresh.find(x => String(x.id) === String(slot.id));
      if (!quotation || Math.round(Number(quotation.prezzo) * 100) !== Math.round(Number(prezzo) * 100) || !isPopbusSlot(quotation)) {
        return res.status(409).json({ error: 'POPBUS: opzione o prezzo cambiati; ripetere la ricerca' });
      }
      if (quotation.punti_da_confermare === true) {
        return res.status(409).json({error:'Per punti da confermare usa la preautorizzazione su carta'});
      }
      if (quotation.prezzo_massimo_popbus != null) {
        return res.status(409).json({ error: 'Per il tetto PopBus è richiesta una preautorizzazione su carta' });
      }
      // Gli ID operativi del client, quando presenti, devono corrispondere alla
      // coppia associata all'ID della quotazione fresca. Mai sostituirli.
      const selectedPickup = req.body.origine_fermata_id ?? slot.origine_fermata_id;
      const selectedDropoff = req.body.destinazione_fermata_id ?? slot.destinazione_fermata_id;
      if (selectedPickup != null || selectedDropoff != null) {
        const pair = quotation.fermate_pixel_popbus;
        if (selectedPickup == null || selectedDropoff == null ||
            String(selectedPickup) !== String(pair?.salita?.fermata_id ?? '') ||
            String(selectedDropoff) !== String(pair?.discesa?.fermata_id ?? '')) {
          return res.status(409).json({ code: 'STOP_PAIR_REQUOTE_REQUIRED',
            error: 'Coppia fermate cambiata: ripetere la ricerca' });
        }
      }
      pixelBySlot.set(slot, quotation);
    }

    await client.query('BEGIN');
    transaction = true;
    await client.query('SELECT id FROM utente WHERE id=$1 FOR UPDATE', [clienteId]);

    const validatedPixel = new Map();
    for (const [slot, quotation] of pixelBySlot) {
      validatedPixel.set(slot, await validatePixelStops(client, slot, quotation));
    }

    const saldoRes = await client.query(
      'SELECT COALESCE(SUM(importo), 0) AS saldo_attuale FROM transazioni_wallet WHERE utente_id = $1',
      [clienteId]
    );

    const saldoDisponibile = parseFloat(saldoRes.rows[0].saldo_attuale || 0);

    if (saldoDisponibile < parseFloat(prezzo)) {
      await client.query('ROLLBACK');
      transaction = false;
      console.log(`❌ [WALLET-PAYMENT:${requestId}] Credito insufficiente. Saldo: ${saldoDisponibile}, Richiesto: ${prezzo}`);
      return res.status(400).json({ 
        error: 'Credito wallet insufficiente', 
        saldo_attuale: saldoDisponibile,
        costo_richiesto: prezzo 
      });
    }

    const transazioneRes = await client.query(
      'INSERT INTO transazioni_wallet (utente_id, importo, tipo, riferimento_id) VALUES ($1, $2, $3, $4) RETURNING id',
      [clienteId, -parseFloat(prezzo), 'SCALATURA_CORSA', requestId]
    );
    const transazioneWalletId = transazioneRes.rows[0].id;

    const pendingRows = [];

    for (const slot of slots) {
      console.log(`🔍 [WALLET-PAYMENT:${requestId}] Analisi Slot: ID=${slot.id}, VeicoloID=${slot.veicolo_id}, is_pool=${slot.is_pool}`);
      
      console.log(`⏰ [DEBUG-DATE:${requestId}] Slot ${slot.id} - start_datetime grezzo dal client:`, slot.start_datetime);
      console.log(`⏰ [DEBUG-DATE:${requestId}] Interpretato in ISO dal server:`, new Date(slot.start_datetime).toISOString());

      const isPopBus = isPopbusSlot(slot);

      let savedRow;

      if (isPopBus) {
        const pixel = validatedPixel.get(slot);
        const quotation = pixelBySlot.get(slot);
        const raccolta = pixel.raccolta_popbus;
        const pair = pixel.fermate_catalogo;
        const salita = pair?.salita ?? (raccolta && !pixel.raccolta_google ? raccolta : origin);
        const discesa = pair?.discesa ?? destination;
        const origineAddress = slot.origine_address || slot.localitaOrigine || 'Partenza';
        const startNodeId = Number(pixel.origine_nodo_territoriale_id);
        const endNodeId = Number(pixel.destinazione_nodo_territoriale_id);
        if (!Number.isSafeInteger(startNodeId) || !Number.isSafeInteger(endNodeId) ||
            startNodeId <= 0 || endNodeId <= 0 || startNodeId === endNodeId) {
          throw Object.assign(new Error('Nodi territoriali PIXEL non validi'), { status: 409 });
        }
        const result = await client.query(
          `INSERT INTO richieste_pop_bus (
            cliente_id, origine, destinazione, start_datetime, posti_richiesti, stato,
            start_node_id, end_node_id, classe, origine_address, destinazione_address,
            prezzo, payment_intent_id, request_id,
            origine_nodo_territoriale_id, destinazione_nodo_territoriale_id,
            origine_fermata_id, destinazione_fermata_id, origine_richiesta
          ) VALUES (
            $1, ST_SetSRID(ST_MakePoint($2,$3),4326),
            ST_SetSRID(ST_MakePoint($4,$5),4326),
            $6, $7, 'in_attesa', $8, $9, $10, $11, $12,
            $13, $14, $15, $16, $17, $18, $19, $20::jsonb
          ) RETURNING *`,
          [
            clienteId,
            Number(salita.lon), Number(salita.lat),
            Number(discesa.lon), Number(discesa.lat),
            slot.start_datetime, slot.posti_richiesti,
            startNodeId, endNodeId,
            slot.classe || 'STANDARD',
            pair?.salita?.nome ?? raccolta?.nome ?? origineAddress,
            pair?.discesa?.nome ?? slot.destinazione_address ?? slot.localitaDestinazione ?? 'Arrivo',
            Number(prezzo), `wallet_${requestId}`, requestId,
            pixel.origine_nodo_territoriale_id,
            pixel.destinazione_nodo_territoriale_id,
            pixel.origine_fermata_id,
            pixel.destinazione_fermata_id,
            (raccolta || pair) ? JSON.stringify({
              lat: Number(origin.lat), lon: Number(origin.lon), indirizzo: origineAddress,
              ...(pixel.raccolta_google && { raccolta_google: true })
            }) : null
          ]
        );

        savedRow = result.rows[0];

      } else {
        if (slot.veicolo_id === undefined || slot.veicolo_id === null) {
          console.error(`🚨 [WALLET-PAYMENT:${requestId}] ERRORE CRITICO: Lo slot ${slot.id} non ha veicolo_id!`);
          throw new Error(`Dato corrotto: veicolo_id mancante per lo slot ${slot.id}`);
        }

        const distanza = slot.distanzaKm || 0;
        const durata = slot.durata_minuti || 0;

        const result = await client.query(
          `INSERT INTO pending (
            veicolo_id, cliente_id, start_datetime, posti_richiesti, tipo_corsa, prezzo, 
            distanza, durata, expires_at, origine, destinazione, stato, payment_intent_id, request_id
          )
            VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9,
            ST_SetSRID(ST_MakePoint($10,$11),4326),
            ST_SetSRID(ST_MakePoint($12,$13),4326),
            'confermata', $14, $15
          ) RETURNING *`,
          [
            slot.veicolo_id,
            clienteId,
            slot.start_datetime,
            slot.posti_richiesti,
            sanitizedType,
            (prezzo / slots.length),
            distanza,
            durata,
            expiresAt,
            slot.origine.lon,
            slot.origine.lat,
            slot.destinazione.lon,
            slot.destinazione.lat,
            `wallet_${transazioneWalletId}`,
            requestId
          ]
        );

        savedRow = result.rows[0];
        // Aggiornamento cache solo dopo COMMIT.
      }
      
      pendingRows.push(savedRow);
      console.log(`📝 [WALLET-PAYMENT:${requestId}] Record inserito correttamente: ${savedRow.id}`);

    }

    await client.query('COMMIT');
    transaction = false;
    // Side effect esterni SOLO dopo il COMMIT: nessuna notifica per richieste annullate.
    for (let i = 0; i < pendingRows.length; i++) {
      const savedRow = pendingRows[i];
      const slot = slots[i];
      if (!isPopbusSlot(slot)) {
        try { await upsertPrenotazione(savedRow); }
        catch (error) { console.error('[WALLET CACHE POSTCOMMIT]', error); }
      }
      try {
        const adminRes = await pool.query("SELECT id FROM utente WHERE tipo = 'admin' ORDER BY id LIMIT 1");
        const targetId = savedRow.autista_id || adminRes.rows[0]?.id;
        if (targetId) await notifyUser(Number(targetId), {
          type: 'NEW_REQUEST', message: 'Nuova richiesta di prenotazione pagata con Wallet',
          role: savedRow.autista_id ? 'driver' : 'admin',
          data: { requestId, rowId: savedRow.id, type, start_datetime: slot.start_datetime }
        });
      } catch (error) { console.error('[WALLET NOTIFY ADMIN POSTCOMMIT]', error); }
      try {
        await notifyUser(Number(clienteId), {
          type: 'REQUEST_CREATED', message: isPopbusSlot(slot) ? 'Richiesta PopBus ricevuta: in attesa di attivazione' : 'La tua prenotazione è stata pagata e confermata con il wallet',
          role: 'cliente', data: { requestId, rowId: savedRow.id, type, start_datetime: slot.start_datetime }
        });
      } catch (error) { console.error('[WALLET NOTIFY CLIENT POSTCOMMIT]', error); }
    }
    console.log(`✅ [WALLET-PAYMENT:${requestId}] Transazione wallet completata con successo.`);
    
    res.json({ 
      success: true, 
      message: 'Pagamento effettuato con successo tramite wallet',
      pending: pendingRows, 
      requestId,
      nuovo_saldo: saldoDisponibile - parseFloat(prezzo)
    });

  } catch (err) {
    if (transaction) { try { await client.query('ROLLBACK'); } catch (rollbackError) { console.error('[WALLET ROLLBACK]', rollbackError); } }
    console.error(`❌ [WALLET-PAYMENT:${requestId}] Errore critico:`, err);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    client.release();
  }
});

export default router;