import { startApiGuardMonitor } from './services/google-api/api-guard-monitor.service.js';

import {
  cleanupExpiredWallet
} from './services/payments/wallet-expiry.service.js';

import Stripe from 'stripe';
import { startTerritorio,expirePopbusWalletHolds } from './services/popbus/v2/territorio.js';
import { initializeWalletExtendedLiveReadiness, operationalMode } from './services/payments/wallet-extended-mode.service.js';
import { initializePopbusWalletReadiness } from './services/payments/popbus-wallet-rollout.js';
import { startAccountRemovals } from './services/auth/account-removals.service.js';
import { startCampaignWorker } from './services/notifications/campaign-worker.service.js';
import notificationPreferences from './routes/notification-preferences.routes.js';
import { startNccOnboardingNotifications } from './services/notifications/ncc-onboarding.service.js';
import { startAdminOperationalNotifications } from './services/notifications/admin-operational.service.js';
// --- DEBUG FATALE: Intercetta crash all'avvio su Render ---
process.on('uncaughtException', (err) => {
  console.error('--- CRASH FATALE (uncaughtException) ---');
  console.error(err);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('--- REJECTION NON GESTITA (unhandledRejection) ---');
  console.error('Reason:', reason);
  console.error('Promise:', promise);
  process.exit(1);
});

import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import cookieParser from 'cookie-parser';
import http from 'http';
import { Server } from 'socket.io';
import { createAdapter } from "@socket.io/redis-adapter";

// ======================= SOCKET + REDIS =======================
import { setupSocket } from './socket.js';
import { ensureRedisReady } from './redis.js';

// ======================= FLOW REGISTRY =======================
import { flowRegistry } from './core/registry/flowRegistry.js';
import { onboardingFlow } from './core/registry/flows/onboarding.flow.js';

// ======================= ROUTES =======================
import flowsRouter from './routes/flows.routes.js';
import adminRouter from './routes/admin/index.js';
import bookingRouter from './routes/booking.routes.js';
import { bookingClienteRouter } from './routes/booking.cliente.routes.js';
import { router as stripeWebhookRouter } from './routes/stripe-webhook.js';
import { router as authRouter } from './routes/auth.routes.js';
import passwordResetRouter from './routes/password-reset.routes.js';
import { disponibilitaRouter } from './routes/disponibilita.routes.js';
import { veicoloRouter } from './routes/veicolo.routes.js';
import { corseRouter } from './routes/corse.routes.js';
import { pendingRouter } from './routes/pending.routes.js';
import { popbusRouter } from './routes/popbus.routes.js';
import pixelRouter from './routes/pixel.routes.js';
import { tariffeRouter } from './routes/tariffe.routes.js';
import distanzaRouter from './routes/distanza.route.js';
import { notificationsRouter } from './routes/notification.routes.js';
import chatRouter from './routes/chat.routes.js';
import searchRouter from './routes/search.routes.js';
import flightsRouter from './routes/flights.routes.js';
import diagnosticaTratteRedisRouter from './routes/diagnostica-tratte-redis.routes.js';
import diagnosticaNccInfrastrutturaRouter from './routes/diagnostica-ncc-infrastruttura.routes.js';
import autistaProfiloRouter from './routes/autistaProfilo.routes.js';
import autistaStatusRouter from './routes/autistaStatus.routes.js';
import documentiAutistaRouter from './routes/documentiAutista.routes.js';
import documentiVeicoloRouter from './routes/documentiVeicolo.routes.js';
import prenotazioniRouter from './routes/prenotazioni.routes.js';
import pagamentiAutistaRouter from './routes/pagamenti.autista.routes.js';
import walletRouter from './routes/wallet.routes.js';
import { eventiRouter } from './routes/eventi.routes.js';
import gmailTestRouter from './routes/gmail-test.routes.js';
// ======================= CONDUCENTI (MODULO AUTONOMO) =======================
import { pool } from './db/db.js';
import { authMiddleware } from './middleware/auth.js';
import { creaRouterToday } from './routes/today/index.js';
import { creaRouterConducenti } from './routes/conducenti.routes.js';

// ======================= SERVICES + WORKERS =======================
import * as pendingService from './services/pending/pending.service.js';
import { loadCachesUltra } from './services/search/search.cache.js';
import { startPixelFirstWorker } from './workers/popbus-pixel-first.worker.js'; 

const app = express();
const port = process.env.PORT || 3001;

// ======================= CORS AGGIORNATO E PERMISSIVO =======================
const isAllowedOrigin = (origin, callback) => {
  if (!origin) return callback(null, true);
  const allowed = ['http://127.0.0.1:8088', 'http://localhost:8088', 'http://localhost:3000', 'https://turentumi.vercel.app', 'https://turentu.onrender.com', 'https://admin.turentu.com', 'https://turentu-admin.pages.dev', 'https://turentu-web-preview.pages.dev', 'https://www.turentu.com', 'https://turentu.com', 'https://today.turentu.com', 'https://hidden-dawn-3c29.todaysalento.workers.dev', 'https://hidden-truth-056d.todaysalento.workers.dev'];
  if (allowed.includes(origin) || origin.endsWith('.vercel.app') || origin.endsWith('.onrender.com')) {
    return callback(null, true);
  }
  console.error(`⚠️ [CORS] Bloccata origine non autorizzata: ${origin}`);
  callback(new Error('CORS non consentito'));
};

app.use(cors({ origin: isAllowedOrigin, credentials: true }));
app.use(cookieParser());

// ======================= STRIPE WEBHOOK =======================
// Deve essere registrato prima di express.json(): Stripe richiede il body raw
// originale per verificare la firma del webhook.
app.use('/webhook-stripe', express.raw({ type: 'application/json' }), stripeWebhookRouter);

// ======================= MIDDLEWARE PARSING JSON =======================
app.use(express.json({ limit: '50mb' }));

// GESTIONE ERRORI PARSING JSON: Previene il crash e risponde con JSON
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.error('❌ Errore parsing JSON:', err.message);
    return res.status(400).json({ error: 'JSON malformato' });
  }
  next();
});

// --- LOG GLOBALE ---
app.use((req, res, next) => {
  console.log(`📡 [REQ] ${req.method} ${req.url} - Origin: ${req.headers.origin}`);
  next();
});

// --- DEBUG MIDDLEWARE: Intercetta richieste veicolo ---
app.use('/api/veicolo', (req, res, next) => {
    console.log(`🔍 [DEBUG_VEICOLO] Accesso al router veicolo: ${req.method} ${req.url}`);
    next();
}, veicoloRouter);

// ======================= ROUTES =======================
app.use('/api/auth', authRouter);
app.use('/api/auth', passwordResetRouter);
app.use('/api/internal/gmail-test', gmailTestRouter);
app.use('/api/notifications', notificationPreferences);
app.use('/api/notifications', notificationsRouter);
app.use('/api/booking', bookingRouter);
app.use('/api/booking', bookingClienteRouter);
app.use('/api/disponibilita', disponibilitaRouter);
app.use('/api/corse', corseRouter);
app.use('/api/pending', pendingRouter);
app.use('/api/popbus', popbusRouter);
app.use('/api/pixel', pixelRouter);
app.use('/api/prenotazioni', prenotazioniRouter);
app.use('/api/pagamenti', pagamentiAutistaRouter);
app.use('/api/tariffe', tariffeRouter);
app.use('/api/distanza', distanzaRouter);
app.use('/api/admin', adminRouter);
app.use('/api/admin', diagnosticaTratteRedisRouter);
app.use('/api/admin', diagnosticaNccInfrastrutturaRouter);
app.use('/api/chat', chatRouter);
import {install as installRaccolta} from './raccolta.mjs';
import {assertCurrentAdmin as adminRaccolta} from './services/production-guard/vehicle-commercial-management.service.js';
import {getDurataDistanza as stradaPB} from './utils/maps.util.js';
import {calcolaPrezzo as prezzoPB} from './utils/pricing.util.js';
installRaccolta(app,pool,authMiddleware,adminRaccolta,stradaPB,prezzoPB);
app.use('/api/search', searchRouter);
app.use('/api/flights', flightsRouter);
app.use('/api/autista/profilo', autistaProfiloRouter);
app.use('/api/autista', autistaStatusRouter);
app.use('/api/autista/documenti', documentiAutistaRouter);
// API conducenti indipendenti da PIXEL e POPBUS
app.use('/api/conducenti', creaRouterConducenti({ pool, authenticate: authMiddleware }));
app.use('/api/documenti', documentiVeicoloRouter);
app.use('/api/flows', flowsRouter);
app.use('/api/wallet', walletRouter);
app.use('/api/eventi', eventiRouter);
if (process.env.TODAY_ENABLED === 'true') app.use('/api/today', creaRouterToday({ pool, authenticate: authMiddleware }));

app.get('/', (_, res) => {
  const sha = process.env.RENDER_GIT_COMMIT;
  if (/^[a-f0-9]{40}$/i.test(sha ?? '')) res.set('X-Turentu-Commit', sha);
  res.json({ status: 'OK', service: 'TURENTU API' });
});
app.get('/api/config/version', (req, res) => { const raw = Number(process.env.ANDROID_MIN_VERSION_CODE ?? 14); const minVersionCode = Number.isSafeInteger(raw) && raw >= 14 ? raw : 14; res.set('Cache-Control', 'no-store'); res.json({ minVersion: "1.0.0", android: { minVersionCode, storeUrl: 'https://play.google.com/store/apps/details?id=com.turentu.app' } }); });

// ======================= SERVER INIT =======================
const server = http.createServer(app);

const io = new Server(server, { 
  cors: { origin: isAllowedOrigin, credentials: true },
  pingTimeout: 60000, 
  pingInterval: 25000,
  transports: ['polling', 'websocket'],
  path: "/socket.io/"
});

const startServer = async () => {
  try {
    console.log('🔄 [INIT] Inizializzazione asincrona servizi...');

    // Redis principale: una sola connect(), gestita da redis.js.
    // In produzione Redis è obbligatorio per l'adapter distribuito Socket.IO.
    const redisClient = await ensureRedisReady();

    const pubClient = redisClient.duplicate();
    const subClient = redisClient.duplicate();
    pubClient.on('error', err => console.error('❌ [SOCKET PUB] Redis:', err));
    subClient.on('error', err => console.error('❌ [SOCKET SUB] Redis:', err));
    await Promise.all([pubClient.connect(), subClient.connect()]);
    if (!pubClient.isReady || !subClient.isReady) {
      throw new Error('SOCKET_REDIS_ADAPTER_NOT_READY');
    }

    io.adapter(createAdapter(pubClient, subClient));
    setupSocket(io);
    startAccountRemovals();
    startNccOnboardingNotifications();
    startAdminOperationalNotifications();
    startApiGuardMonitor();
    startCampaignWorker();
    if (process.env.POPBUS_PUNTI_PROVVISORI === '1' || process.env.POPBUS_TERRITORIO_DRAIN === '1') {
      startTerritorio(pool,new Stripe(process.env.STRIPE_SECRET_KEY,{apiVersion:'2022-11-15'}));
    }

    const popbusWalletReadiness=await initializePopbusWalletReadiness(pool);
    if(process.env.WALLET_EXTENDED_LIVE_PROCESSING_ENABLED==='true'){const extended=await initializeWalletExtendedLiveReadiness(pool);console.log('[WALLET EXTENDED LIVE READINESS]',extended.ready?'ready':'schema_incomplete');}
    if(process.env.POPBUS_WALLET_ENABLED==='true') console.log('[POPBUS WALLET READINESS]',popbusWalletReadiness.reason);

    flowRegistry.register(onboardingFlow);
    
    console.log('🔄 [INIT] Caricamento Cache Ultra in corso...');
    await loadCachesUltra(); 
    console.log('✅ [INIT] Cache Ultra caricata.');
    


    // PRODUCTION_WALLET_SCHEDULER_V3

    // Cleanup legacy: esecuzione all'avvio.
    // Nessuna nuova periodicita Stripe.

    void pendingService.cleanupExpired().catch(error=>{
      console.error(
        '[LEGACY PENDING CLEANUP ERROR]',
        error.code ?? error.message
      );
    });

    // Wallet: scheduler indipendente.

    const walletExpiryIntervalMs = 60000;

    let walletExpiryRunning = false;
    let popbusWalletCursor=0;

    const runWalletExpiry = async () => {

      if(walletExpiryRunning){
        return;
      }

      walletExpiryRunning = true;

      try{

        await cleanupExpiredWallet(pool);
        if(operationalMode()!==null){
          const {reconcileExtendedWallet}=await import('./services/payments/wallet-extended-operational.service.js');
          const {expireExtendedWallet}=await import('./services/payments/wallet-checkout-extended.service.js');
          await expireExtendedWallet(pool);
          const walletSummary=await reconcileExtendedWallet(pool);
          if(walletSummary.failures?.length)console.error('[WALLET EXTENDED RECONCILIATION]',walletSummary.failures);
        }

      }catch(error){

        console.error(
          '[WALLET EXPIRY ERROR]',
          error.code ?? error.message
        );

      }finally{

        // Drain already-created holds even when request creation or territory flags are off.
        try { popbusWalletCursor=(await expirePopbusWalletHolds(pool,popbusWalletCursor)).cursor; }
        catch(error){console.error('[POPBUS WALLET EXPIRY ERROR]',error.code??error.message);}
        walletExpiryRunning = false;
      }
    };

    void runWalletExpiry();

    const walletExpiryTimer = setInterval(
      ()=>void runWalletExpiry(),
      walletExpiryIntervalMs
    );

    walletExpiryTimer.unref();

    console.log(
      '[WALLET EXPIRY] Scheduler indipendente: 60 secondi'
    );

    const { avviaScadenzaGeometrieGoogle } = await import('./services/pixel/pixel-google-provisional.service.js');
    await avviaScadenzaGeometrieGoogle();

    if (
  process.env.POPBUS_PIXEL_FIRST_ENABLED === 'true' &&
  process.env.POPBUS_PIXEL_FIRST === '1'
) {
      startPixelFirstWorker();
      console.log('⚙️ [PIXEL FIRST] Scheduler PIXEL-first V2 avviato.');
    } else {
      console.log('⏸️ [PIXEL FIRST] Scheduler PIXEL-first V2 sospeso.');
    }
    
    // ======================= POPBUS RECONCILIATION =======================
    // Disabilitato per default: non avviare riconciliazioni durante i collaudi.
    if (process.env.POPBUS_RECON_WORKER_ENABLED === 'YES') {
      const { startPopbusReconciliationWorker } = await import('./workers/popbus-reconciliation.worker.js');
      startPopbusReconciliationWorker();
      console.log('[POPBUS RECON] Scheduler riconciliazione avviato.');
    } else {
      console.log('[POPBUS RECON] Scheduler riconciliazione disabilitato.');
    }

    // ======================= PIXEL TERRITORIALE =======================
    // Modalità SHADOW: sola diagnostica e audit, nessuna registrazione fermate.
    // Il controllo orario rispetta il cooldown persistente configurato nel DB.
    if (process.env.PIXEL_TERRITORIAL_MODE === 'SHADOW') {
      const {
        parsePixelTerritorialConfig,
        runPixelTerritorialCycle
      } = await import('./services/pixel/pixel-territorial-runner.service.js');

      const territorialConfig = parsePixelTerritorialConfig();
      let territorialRunning = false;

      const executeTerritorialCycle = async () => {
        if (territorialRunning) return;
        territorialRunning = true;
        try {
          const result = await runPixelTerritorialCycle(territorialConfig);
          console.log('[PIXEL TERRITORIALE] ciclo completato', result);
        } catch (error) {
          console.error('[PIXEL TERRITORIALE] errore ciclo:', error);
        } finally {
          territorialRunning = false;
        }
      };

      // Non bloccare l'avvio delle API durante la diagnostica territoriale.
      void executeTerritorialCycle();

      const territorialInterval = setInterval(
        executeTerritorialCycle,
        60 * 60 * 1000
      );
      territorialInterval.unref();

      console.log('⚙️ [PIXEL TERRITORIALE] Scheduler SHADOW avviato.');
    } else {
      console.log('⏸️ [PIXEL TERRITORIALE] Scheduler disabilitato.');
    }

    // Render non riceve traffico HTTP finché Redis, Socket.IO e le cache
    // non sono stati inizializzati correttamente.
    await new Promise((resolve, reject) => {
      const onError = error => reject(error);
      server.once('error', onError);
      server.listen(port, '0.0.0.0', () => {
        server.off('error', onError);
        console.log(`🚀 [SERVER] In ascolto su porta ${port}`);
        resolve();
      });
    });
    console.log('✅ [INIT] Sistema pienamente operativo.');

    // EVENT EXTRACTION WORKER V3.5.8
    if (process.env.EVENT_EXTRACTION_WORKER_ENABLED === 'true') {
      try {
        const { startEventExtractionWorker } = await import('./workers/event-extraction.worker.js');
        await startEventExtractionWorker();
      } catch (error) {
        console.error('[EVENT EXTRACTION] Avvio worker fallito:', error.message);
      }
    } else {
      console.log('[EVENT EXTRACTION] Worker disabilitato.');
    }
  } catch (err) {
    console.error('💥 [CRITICAL] Errore durante l\'inizializzazione:', err);
    process.exit(1);
  }
};

startServer();

export { io, server };


import { startEventImagePublicationWorker } from "./workers/event-image-publication.worker.js";
startEventImagePublicationWorker();
import {
    startEventCoverQualityWorker
} from "./workers/event-cover-quality.worker.js";

startEventCoverQualityWorker();