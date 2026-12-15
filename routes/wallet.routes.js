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
    
    const saldoRes = await pool.query(
      'SELECT COALESCE(SUM(importo), 0) AS saldo_attuale FROM transazioni_wallet WHERE utente_id = $1',
      [clienteId]
    );

    const saldo = parseFloat(saldoRes.rows[0].saldo_attuale || 0);

    return res.json({
      success: true,
      saldo_attuale: saldo
    });
  } catch (error) {
    console.error("❌ [WALLET-SALDO] Errore calcolo saldo da transazioni:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ======================= ROUTE INIZIALIZZAZIONE RICARICA (STRIPE) =======================
router.post('/ricarica/init', authMiddleware, async (req, res) => {
  const requestId = uuidv4();

  try {
    const { importo } = req.body;
    const clienteId = req.user.id;

    if (!importo || importo <= 0) {
      return res.status(400).json({ success: false, error: 'Importo non valido' });
    }

    console.log(`💳 [RICARICA-INIT:${requestId}] Richiesta Stripe PaymentIntent per €${importo}, utente ${clienteId}`);

    // Stripe richiede l'importo in centesimi (es. 20 euro = 2000 centesimi)
    const amountInCents = Math.round(parseFloat(importo) * 100);

    // 1. Crea il PaymentIntent su Stripe
    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountInCents,
      currency: 'eur',
      metadata: {
        clienteId: clienteId.toString(),
        tipo: 'RICARICA_WALLET'
      },
      automatic_payment_methods: { enabled: true },
    });

    console.log(`✅ [RICARICA-INIT:${requestId}] PaymentIntent creato con successo: ${paymentIntent.id}`);

    // Restituisce il client_secret necessario all'app mobile per aprire la schermata di pagamento di Stripe
    return res.json({
      success: true,
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      importo
    });

  } catch (error) {
    console.error(`❌ [RICARICA-INIT:${requestId}] Errore Stripe:`, error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ======================= ROUTE CONFERMA RICARICA (OPZIONALE MA UTILE) =======================
// Da chiamare dall'app mobile dopo che il pagamento con Stripe è andato a buon fine, 
// oppure puoi farlo gestire in automatico tramite i Webhook di Stripe.
router.post('/ricarica/conferma', authMiddleware, async (req, res) => {
  const client = await pool.connect();
  const requestId = uuidv4();

  try {
    const { paymentIntentId } = req.body;
    const clienteId = req.user.id;

    if (!paymentIntentId) {
      return res.status(400).json({ success: false, error: 'Dati pagamento mancanti' });
    }

    // Verifica lo stato direttamente da Stripe per sicurezza
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

    if (paymentIntent.metadata?.tipo !== 'RICARICA_WALLET' ||
        String(paymentIntent.metadata?.clienteId) !== String(clienteId) ||
        paymentIntent.currency !== 'eur' ||
        !Number.isSafeInteger(paymentIntent.amount_received) || paymentIntent.amount_received <= 0) {
      return res.status(403).json({ success: false, error: 'Ricarica non associata all’utente o importo non valido' });
    }
    const importo = paymentIntent.amount_received / 100;
    if (paymentIntent.status !== 'succeeded') {
      return res.status(400).json({ success: false, error: 'Il pagamento non è stato completato su Stripe' });
    }

    await client.query('BEGIN');

    // Serializza le conferme concorrenti dello stesso PaymentIntent.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [paymentIntentId]);
    // Controlla che questa transazione non sia già stata registrata (prevenzione doppie ricariche)
    const checkRes = await client.query(
      'SELECT id FROM transazioni_wallet WHERE riferimento_id = $1',
      [paymentIntentId]
    );

    if (checkRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: 'Transazione già registrata' });
    }

    // Registra la ricarica effettiva nel database
    const transazioneRes = await client.query(
      'INSERT INTO transazioni_wallet (utente_id, importo, tipo, riferimento_id) VALUES ($1, $2, $3, $4) RETURNING id',
      [clienteId, parseFloat(importo), 'RICARICA_WALLET', paymentIntentId]
    );

    const transazioneId = transazioneRes.rows[0].id;

    // Ricalcola il saldo aggiornato
    const saldoRes = await client.query(
      'SELECT COALESCE(SUM(importo), 0) AS saldo_attuale FROM transazioni_wallet WHERE utente_id = $1',
      [clienteId]
    );

    const nuovoSaldo = parseFloat(saldoRes.rows[0].saldo_attuale || 0);

    await client.query('COMMIT');

    console.log(`✅ [RICARICA-CONFERMA:${requestId}] Credito caricato. Utente: ${clienteId}, Importo: €${importo}`);

    return res.json({
      success: true,
      message: 'Ricarica accreditata con successo',
      nuovo_saldo: nuovoSaldo
    });

  } catch (error) {
    await client.query('ROLLBACK');
    console.error(`❌ [RICARICA-CONFERMA:${requestId}] Errore:`, error);
    return res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
});

// ======================= ROUTE PAGAMENTO WALLET =======================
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