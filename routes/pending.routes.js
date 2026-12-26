import {walletOperationalEnabled} from '../services/payments/wallet-extended-operational.service.js';
import express from 'express';
import Stripe from 'stripe';
import { pool } from '../db/db.js';
import { authMiddleware } from '../middleware/auth.js';
import { getIO } from '../socket.js';
import { prenotaCorsa } from '../services/prenotazione/prenotazione.service.js';
import { createCorsaFromPending, preparaCicloNccCondiviso } from '../services/corsa/corsa.service.js';
import { assegnaConducente } from '../services/conducenti/assegnazioni.service.js';
import { upsertCorsa, upsertTratta } from '../services/search/search.cache.js';
import { CacheManager } from '../utils/cacheManager.js';
import { notifyUser } from '../services/notifications/notification.service.js';
import { clientRideAcceptedCopy } from '../services/notifications/ride-notification-copy.js';
import {
  bloccaVeicoloPerAssegnazione,
  verificaTrasferimentiVeicolo
} from '../services/booking/vehicle-commitments.service.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const router = express.Router();
router.use(authMiddleware);

router.get('/autista/:veicolo_id', async (req, res) => {
    const client = await pool.connect();
    try {
        const { veicolo_id } = req.params;
        const veicoloId = Number(veicolo_id);
        const operatoreId = Number(req.user?.id);
        if (!Number.isSafeInteger(veicoloId) || veicoloId <= 0) {
            return res.status(400).json({ error: 'ID veicolo non valido' });
        }
        if (!Number.isSafeInteger(operatoreId) || operatoreId <= 0) {
            return res.status(403).json({ error: 'Operatore non autorizzato' });
        }
        const { rows: proprietari } = await client.query(
            'SELECT id FROM veicolo WHERE id=$1 AND driver_id=$2',
            [veicoloId, operatoreId]
        );
        if (!proprietari.length) {
            return res.status(403).json({ error: 'Veicolo non tuo' });
        }
        const result = await client.query(
            `SELECT 
                id, veicolo_id, cliente_id, start_datetime, durata, posti_richiesti, tipo_corsa, created_at, expires_at, stato, 
                COALESCE(prezzo, 0)::float AS prezzo, ar_group_id,ar_tratta,ar_vincolata,
                CASE WHEN ar_vincolata THEN EXISTS(SELECT 1 FROM public.ar_accettazioni aa WHERE aa.pending_id=pending.id AND aa.stato='provvisoria' AND aa.expires_at>now()) ELSE false END AS accettazione_provvisoria,
                ${walletOperationalEnabled()?"EXISTS(SELECT 1 FROM public.wallet_extended_legs l WHERE l.pending_id=pending.id AND l.operator_id IS NOT NULL AND l.booking_id IS NULL)":'false'} AS wallet_accettazione_provvisoria,
                posti_totali, posti_disponibili, payment_intent_id, request_id, corsa_id, distanza,
                CASE 
                    WHEN origine_address IS NULL OR origine_address LIKE '%POINT%' OR origine_address LIKE '%(%' OR origine_address = '' 
                    THEN 'Punto di partenza' 
                    ELSE origine_address 
                END AS origine_address,
                CASE 
                    WHEN destinazione_address IS NULL OR destinazione_address LIKE '%POINT%' OR destinazione_address LIKE '%(%' OR destinazione_address = '' 
                    THEN 'Destinazione' 
                    ELSE destinazione_address 
                END AS destinazione_address
               FROM pending 
               WHERE veicolo_id = $1 AND stato = 'pending'`,
            [veicoloId]
        );
        res.json({ pendings: result.rows });
    } catch (err) {
        console.error("❌ Errore in GET /api/pending/autista/:id:", err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

router.post('/:id/accetta', async (req, res) => {
  const client = await pool.connect();
  const notificheDaInviare = [];
  const tratteDaAggiornare = [];
  const id = Number(req.params.id);

  console.log(`🔍 [ACCETTA] Ricevuta richiesta per accettare il pending ID: ${id}`);

  let committed=false;
  let clientReleased = false;
  try {
    await client.query('BEGIN');

    // Lettura non bloccante: identifica il veicolo prima di acquisire lock.
    const preliminare = await client.query(
      'SELECT veicolo_id,payment_intent_id FROM pending WHERE id = $1', [id]
    );
    if (!preliminare.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Pending non trovato' });
    }
    if(String(preliminare.rows[0].payment_intent_id??'').startsWith('wext:')){
      await client.query('ROLLBACK'); client.release(); clientReleased=true;
      try{
        const {acceptExtendedNccPending}=await import('../services/booking/wallet-extended-ncc-acceptance.service.js');
        const result=await acceptExtendedNccPending(pool,{pendingId:id,operatorId:req.user.id,choice:req.body?.conducente??null});
        return res.status(result.confermata?200:202).json(result);
      }catch(e){return res.status(e.status??503).json({code:e.code??'WALLET_EXTENDED_ACCEPTANCE_RECONCILIATION_REQUIRED',error:'Accettazione Wallet non completata'});}
    }
    const veicoloIdPreliminare = Number(preliminare.rows[0].veicolo_id);
    if (!Number.isSafeInteger(veicoloIdPreliminare) || veicoloIdPreliminare <= 0) {
      throw new Error('Veicolo pending non valido');
    }
    // Ordine comune: veicolo prima del pending; il lock resta fino al COMMIT/ROLLBACK.
    await bloccaVeicoloPerAssegnazione(client, veicoloIdPreliminare);

    const pendingRes = await client.query(`
        SELECT *, 
          CASE 
            WHEN origine_address IS NULL OR origine_address LIKE '%POINT%' OR origine_address LIKE '%(%' OR origine_address = 'N/D' OR origine_address = '' 
            THEN 'Punto di partenza' 
            ELSE origine_address 
          END AS origine_address,
          CASE 
            WHEN destinazione_address IS NULL OR destinazione_address LIKE '%POINT%' OR destinazione_address LIKE '%(%' OR destinazione_address = 'N/D' OR destinazione_address = '' 
            THEN 'Destinazione' 
            ELSE destinazione_address 
          END AS destinazione_address
        FROM pending 
        WHERE id = $1 FOR UPDATE
    `, [id]);

    if (!pendingRes.rows.length) {
      console.warn(`⚠️ [ACCETTA] Pending ID ${id} non trovato nel database.`);
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Pending non trovato' });
    }

    const p = pendingRes.rows[0];
    // Il pending potrebbe essere stato riassegnato durante l'attesa del lock.
    if (Number(p.veicolo_id) !== veicoloIdPreliminare) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Veicolo della richiesta cambiato: ripetere', code: 'PENDING_VEHICLE_CHANGED' });
    }
    // A/R vincolato: non elaborare una sola tratta con il flusso NCC singolo.
    // La conferma coordinata richiede un orchestratore che verifichi entrambe
    // le tratte, le autorizzazioni Stripe e l'eventuale attivazione PopBus.
    // Questa protezione non modifica il comportamento delle corse singole.
    if (p.ar_vincolata === true) {
      await client.query('ROLLBACK');
      if (p.tipo_corsa === 'privata' &&
          ((process.env.PRIVATE_AR_LIVE_ENABLED === 'true' && process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_')) ||
           (process.env.PRIVATE_AR_PROVISIONAL_TEST_ENABLED === 'true' &&
            process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')))) {
        // Il coordinatore riapre la transazione con lock gruppo, poi veicoli.
        client.release();
        clientReleased = true;
        try {
          const { coordinaAccettazioneProvvisoriaNccAR } =
            await import('../services/booking/ar-ncc-acceptance-coordinator.service.js');
          const risultato = await coordinaAccettazioneProvvisoriaNccAR({
            arGroupId: p.ar_group_id, operatoreId: req.user.id, rollbackOnly: false,
            pendingId: p.id, sceltaConducente: req.body?.conducente
          });
          return res.status(risultato.confermata ? 200 : 202).json({
            ...risultato,
            accettazione_provvisoria: !risultato.confermata
          });
        } catch (error) {
          console.error('[ACCETTA NCC A/R]', p.ar_group_id, error.code);
          return res.status(error.status || 500).json({
            code: error.code || 'AR_NCC_PROVISIONAL_ACCEPT_FAILED',
            error: 'Accettazione provvisoria A/R non riuscita'
          });
        }
      }
      return res.status(409).json({
        error: 'Prenotazione A/R vincolata: accettazione coordinata non ancora disponibile',
        code: 'AR_COORDINATED_ACCEPTANCE_REQUIRED',
        ar_group_id: p.ar_group_id,
        ar_tratta: p.ar_tratta
      });
    }
    console.log(`📋 [ACCETTA] Dati pending trovati:`, { id: p.id, stato: p.stato, veicolo_id: p.veicolo_id, cliente_id: p.cliente_id, tipo_corsa: p.tipo_corsa, corsa_id: p.corsa_id });

    const {rows:owner}=await client.query('SELECT driver_id FROM veicolo WHERE id=$1',[p.veicolo_id]);
    if(!owner.length||Number(owner[0].driver_id)!==Number(req.user.id)){
      await client.query('ROLLBACK');return res.status(403).json({error:'Veicolo non tuo'});
    }
    if(!p.expires_at||new Date(p.expires_at)<=new Date()){
      await client.query('ROLLBACK');return res.status(409).json({error:'Richiesta scaduta'});
    }
    if (p.stato !== 'pending') {
      console.warn(`⚠️ [ACCETTA] Tentativo di accettare un pending con stato non valido ('${p.stato}'). Richiesto 'pending'.`);
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Non disponibile (stato non valido)' });
    }

    const result = await client.query(
      `UPDATE pending SET stato = 'accettata' WHERE id = $1 
       RETURNING *, ST_X(origine::geometry) AS origine_lon, ST_Y(origine::geometry) AS origine_lat,
       ST_X(destinazione::geometry) AS destinazione_lon, ST_Y(destinazione::geometry) AS destinazione_lat,
       start_offset, end_offset,
       EXTRACT(EPOCH FROM durata) / 60 AS durata_minuti`,
      [id]
    );

    for (const pRow of result.rows) {
      pRow.origine_address = p.origine_address;
      pRow.destinazione_address = p.destinazione_address;
      // Durata PostgreSQL INTERVAL normalizzata in minuti per il servizio corsa.
      const durataMinuti = Number(pRow.durata_minuti);
      if (!Number.isFinite(durataMinuti) || durataMinuti <= 0) {
        const error = new Error('Durata pending non valida');
        error.code = 'NCC_MISSION_GEO_INVALID';
        throw error;
      }
      pRow.durata_minuti = durataMinuti;
      pRow.durataMinuti = durataMinuti;

      const driverRes = await client.query(
        `SELECT v.driver_id, u.nome AS driver_nome FROM veicolo v 
         JOIN utente u ON u.id = v.driver_id WHERE v.id = $1`, [pRow.veicolo_id]
      );

      const driverId = driverRes.rows[0]?.driver_id ?? req.user?.id;
      const driverNome = driverRes.rows[0]?.driver_nome ?? 'Autista N/D';
      
      const isPopBus = (pRow.tipo_corsa === 'popbus' || pRow.direttrice_id != null);

      console.log(`🚗 [ACCETTA] Analisi tipologia corsa -> isPopBus: ${isPopBus}, corsa_id presente: ${!!pRow.corsa_id}`);

      // AGGIORNATO: Inclusi start_offset ed end_offset per evitare offset a zero o NaN
      const segmenti = { 
          startIdx: pRow.start_index_polyline == null ? NaN : Number(pRow.start_index_polyline),
          endIdx: pRow.end_index_polyline == null ? NaN : Number(pRow.end_index_polyline),
          start_offset: pRow.start_offset == null ? NaN : Number(pRow.start_offset),
          end_offset: pRow.end_offset == null ? NaN : Number(pRow.end_offset),
          latSalita: Number(pRow.origine_lat),
          lonSalita: Number(pRow.origine_lon),
          latDiscesa: Number(pRow.destinazione_lat),
          lonDiscesa: Number(pRow.destinazione_lon),
          tratta_id: pRow.tratta_id == null ? null : Number(pRow.tratta_id)
      };

      let corsa;
      let prenotazioneEffettuata = false;

      // Ignoriamo il corsa_id se corrisponde al veicolo_id (evitando il falso ID veicolo scambiato per corsa)
      const validCorsaId = pRow.corsa_id ?? null;
      const isNccCondivisa = !isPopBus && pRow.tipo_corsa === 'condivisa';
      const primaNccCondivisibile = isNccCondivisa && pRow.corsa_id == null && pRow.tratta_id == null;
      // Una condivisa NCC deve agganciarsi esclusivamente a una corsa esistente.
      if (isNccCondivisa && !primaNccCondivisibile && (!Number.isSafeInteger(Number(validCorsaId)) || Number(validCorsaId) <= 0)) {
        const error = new Error('Corsa condivisa non associata: ripetere la ricerca');
        error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
        throw error;
      }

      // Fail-closed: gli offset devono provenire dal matching reale, non da default.
      // Non si presume che una corsa sia compatibile solo perche' l'ID esiste.
      if (isNccCondivisa && !primaNccCondivisibile && (
        !Number.isSafeInteger(segmenti.startIdx) || segmenti.startIdx < 0 ||
        !Number.isSafeInteger(segmenti.endIdx) || segmenti.endIdx <= segmenti.startIdx ||
        !Number.isFinite(segmenti.start_offset) || segmenti.start_offset < 0 ||
        !Number.isFinite(segmenti.end_offset) || segmenti.end_offset <= segmenti.start_offset ||
        !Number.isFinite(segmenti.latSalita) || !Number.isFinite(segmenti.lonSalita) ||
        !Number.isFinite(segmenti.latDiscesa) || !Number.isFinite(segmenti.lonDiscesa) ||
        Math.abs(segmenti.latSalita) > 90 || Math.abs(segmenti.latDiscesa) > 90 ||
        Math.abs(segmenti.lonSalita) > 180 || Math.abs(segmenti.lonDiscesa) > 180
      )) {
        const error = new Error('Dati di aggancio alla condivisa mancanti o non validi: ripetere la ricerca');
        error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
        throw error;
      }

      if (isNccCondivisa && !primaNccCondivisibile) {
        if (!Number.isSafeInteger(segmenti.tratta_id) || segmenti.tratta_id <= 0) {
          const error = new Error('NCC condivisa: tratta_id mancante nel pending');
          error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
          throw error;
        }

      }

      if (validCorsaId) {
        console.log(`🔍 [ACCETTA] Verifica esistenza corsa associata ID: ${validCorsaId}`);
        const corsaRes = await client.query(`SELECT * FROM corse WHERE id = $1 FOR UPDATE`, [validCorsaId]);
        corsa = corsaRes.rows[0];
        if (isNccCondivisa && (!corsa ||
            String(corsa.tipo_corsa).trim().toLowerCase() !== 'condivisa' ||
            Number(corsa.veicolo_id) !== Number(pRow.veicolo_id) ||
            String(corsa.stato) !== 'prenotabile')) {
          const error = new Error('Corsa condivisa non disponibile o incompatibile: ripetere la ricerca');
          error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
          throw error;
        }
        
        if (!corsa) {
          console.warn(`⚠️ [ACCETTA] Corsa ID ${validCorsaId} non trovata. Creazione nuova corsa d'emergenza...`);
        }
      }

       // Blocchiamo prima la missione (sopra), poi la tratta: ordine coerente con prenotaCorsa.
       // La programmazione flessibile avviene solo dopo che la prenotazione e Stripe
       // sono stati verificati, sempre nella medesima transazione.
       let ritornoFlessibile = null;
       if (isNccCondivisa && !primaNccCondivisibile) {
         const { rows: tratte } = await client.query(`
           SELECT t.*, a.arrivo_previsto AS arrivo_andata,
                  a.distanza_km AS km_andata
           FROM public.corse_tratte t
           JOIN public.corse_tratte a
             ON a.corsa_id=t.corsa_id AND a.direzione='andata'
           WHERE t.id=$1 AND t.corsa_id=$2
           FOR UPDATE OF t
         `, [segmenti.tratta_id, validCorsaId]);
         if (tratte.length !== 1) {
           const error = new Error('NCC condivisa: tratta non disponibile o andata assente');
           error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
           throw error;
         }
         const t = tratte[0];
         if (t.stato_temporale === 'flessibile' && t.direzione === 'ritorno' &&
             t.partenza_prevista == null && t.prima_prenotazione_id == null) {
           const kmAndata = Number(t.km_andata);
           const arrivoAndata = new Date(t.arrivo_andata).getTime();
           const salita = new Date(pRow.start_datetime).getTime();
           const durataMs = Number(t.durata_secondi) * 1000;
           const distanzaMetri = Number(t.distanza_km) * 1000;
           const startOffset = segmenti.start_offset;
           const bufferMin = kmAndata <= 15 ? 20 : kmAndata <= 30 ? 30 :
             kmAndata <= 60 ? 45 : kmAndata <= 100 ? 60 :
             kmAndata <= 150 ? 90 : 120;
           if (![kmAndata, arrivoAndata, salita, durataMs, distanzaMetri].every(Number.isFinite) ||
               kmAndata <= 0 || durataMs <= 0 || distanzaMetri <= 0 ||
               startOffset > distanzaMetri || segmenti.end_offset > distanzaMetri * 1.05) {
             const error = new Error('NCC ritorno: dati temporali o distanze non validi');
             error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
             throw error;
           }
           // Stessa formula del matching: orario richiesto al punto di salita.
           const partenza = salita - durataMs * Math.min(1, startOffset / distanzaMetri);
           if (partenza < arrivoAndata || partenza > arrivoAndata + bufferMin * 60000) {
             const error = new Error('NCC ritorno: richiesta fuori dalla finestra temporale');
             error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
             throw error;
           }
            const fineCiclo = new Date(corsa.fine_ciclo_operativo).getTime();
            if (!Number.isFinite(fineCiclo) || partenza + durataMs > fineCiclo) {
              const error = new Error('NCC ritorno oltre il ciclo operativo riservato');
              error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
              throw error;
            }
           ritornoFlessibile = {
             trattaId: Number(t.id),
             partenza: new Date(partenza),
             arrivo: new Date(partenza + durataMs)
           };
         } else if (t.stato_temporale !== 'programmato' || !t.partenza_prevista) {
           const error = new Error('NCC condivisa: tratta temporale non disponibile');
           error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
           throw error;
         } else {
           // Ricontrollo dell'orario al punto di salita anche per ritorni già programmati.
           const partenza = new Date(t.partenza_prevista).getTime();
           const salita = new Date(pRow.start_datetime).getTime();
           const durataMs = Number(t.durata_secondi) * 1000;
           const distanzaMetri = Number(t.distanza_km) * 1000;
           if (![partenza, salita, durataMs, distanzaMetri].every(Number.isFinite) ||
               durataMs <= 0 || distanzaMetri <= 0 ||
               Math.abs(partenza + durataMs * Math.min(1, segmenti.start_offset / distanzaMetri) - salita) > 30 * 60000) {
             const error = new Error('NCC condivisa: orario di salita non più compatibile');
             error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
             throw error;
           }
         }
       }

      // Se non esiste una corsa valida associata, la creiamo da zero o la gestiamo in base al tipo
      if (!corsa) {
        if (isNccCondivisa && !primaNccCondivisibile) {
          const error = new Error('Corsa condivisa non trovata: non è consentito crearne una sostitutiva');
          error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
          throw error;
        }
        if (isPopBus) {
          console.log(`🚌 [ACCETTA] Creazione corsa PopBus da pending...`);
          const resCorsa = await createCorsaFromPending(pRow, null, client, true, driverId);
          corsa = resCorsa.corsa ?? resCorsa;

          prenotazioneEffettuata = true; 
        } else {
          // STEP 4.37.25: continuita' operativa del singolo veicolo.
          // Si controllano sia le sovrapposizioni sia i trasferimenti reali
          // rispetto agli impegni NCC, POPBUS e A/R gia' presenti.
          // Le prenotazioni aggiunte a una corsa condivisa esistente non
          // entrano in questo ramo: non costituiscono una nuova missione.
          const inizioMissione = new Date(pRow.start_datetime);
          const fineMissione = new Date(
            inizioMissione.getTime() + durataMinuti * 60 * 1000
          );
          const origineLat = pRow.origine_lat == null ? NaN : Number(pRow.origine_lat);
          const origineLon = pRow.origine_lon == null ? NaN : Number(pRow.origine_lon);
          const destinazioneLat = pRow.destinazione_lat == null ? NaN : Number(pRow.destinazione_lat);
          const destinazioneLon = pRow.destinazione_lon == null ? NaN : Number(pRow.destinazione_lon);
          if (
            !Number.isFinite(inizioMissione.getTime()) ||
            !Number.isFinite(fineMissione.getTime()) ||
            inizioMissione >= fineMissione ||
            !Number.isFinite(origineLat) || Math.abs(origineLat) > 90 ||
            !Number.isFinite(origineLon) || Math.abs(origineLon) > 180 ||
            !Number.isFinite(destinazioneLat) || Math.abs(destinazioneLat) > 90 ||
            !Number.isFinite(destinazioneLon) || Math.abs(destinazioneLon) > 180
          ) {
            const error = new Error('Coordinate o orari della missione NCC non validi');
            error.code = 'NCC_MISSION_GEO_INVALID';
            error.status = 409;
            throw error;
          }

          console.log(`🚙 [ACCETTA] Creazione nuova corsa dedicata...`);
          // Base operativa dichiarata del veicolo (PostGIS geography, WGS84).
          const vRes = await client.query(`
            SELECT id, posti_totali,
                   ST_Y(coord::geometry) AS lat_base,
                   ST_X(coord::geometry) AS lon_base
            FROM veicolo
            WHERE id = $1
          `, [pRow.veicolo_id]);
          if (!vRes.rows.length) throw new Error(`Veicolo ${pRow.veicolo_id} non trovato`);
          const v = vRes.rows[0];
          const veicoloNcc = {id:v.id,posti:v.posti_totali,posti_totali:v.posti_totali,
            lat_base:v.lat_base,lon_base:v.lon_base};
          const cicloNccPreparato = isNccCondivisa
            ? await preparaCicloNccCondiviso(pRow,veicoloNcc) : null;
          const missioneVerifica = cicloNccPreparato ? {
            inizio:cicloNccPreparato.inizio,fine:cicloNccPreparato.fine,
            origine:cicloNccPreparato.origine,destinazione:cicloNccPreparato.destinazione
          } : {
            inizio:inizioMissione,fine:fineMissione,
            origine:{lat:origineLat,lon:origineLon},destinazione:{lat:destinazioneLat,lon:destinazioneLon}
          };
          const verifica = await verificaTrasferimentiVeicolo(
            client,
            pRow.veicolo_id,
            missioneVerifica
          );
          if (!verifica.compatibile) {
            console.warn('[VEHICLE COMMITMENTS] Assegnazione NCC non compatibile', {
              pendingId: pRow.id,
              veicoloId: pRow.veicolo_id,
              conflitti: verifica.conflitti.map(x => ({
                fonte: x.impegno?.fonte,
                riferimento_id: x.impegno?.riferimento_id,
                motivo: x.motivo
              })),
              nonVerificabili: verifica.nonVerificabili.map(x => ({
                fonte: x.impegno?.fonte,
                riferimento_id: x.impegno?.riferimento_id,
                motivo: x.motivo
              }))
            });
            const error = new Error(
              'Veicolo non disponibile: sovrapposizione, trasferimento impossibile o non verificabile'
            );
            error.code = 'VEHICLE_COMMITMENT_CONFLICT';
            error.status = 409;
            throw error;
          }

          if (cicloNccPreparato) pRow.cicloNccPreparato = cicloNccPreparato;
          const resCorsa = await createCorsaFromPending(pRow, {
            id: v.id,
            posti: v.posti_totali,
            posti_totali: v.posti_totali,
            lat_base: v.lat_base,
            lon_base: v.lon_base
          }, client, false);
          corsa = resCorsa.corsa ?? resCorsa;
          // Se il client ha indicato un conducente, non ignorare la scelta
          // anche quando la feature flag non e' attiva. In assenza di scelta,
          // si conserva il percorso legacy se la flag e' disabilitata.
          // Il titolare NCC e' l'operatore, non necessariamente il conducente fisico.
          const sceltaConducente = req.body?.conducente;
          const sceltaEsplicita = sceltaConducente != null;
          if (process.env.NCC_CONDUCENTI_ENABLED === 'true' || sceltaEsplicita) {
            const ciclo = corsa?.cicloOperativoNcc;
            if (!ciclo?.inizio || !ciclo?.fine) {
              const error = new Error('Durata completa del ciclo NCC non verificabile');
              error.code = 'NCC_CICLO_OPERATIVO_INVALIDO';
              error.status = 409;
              throw error;
            }
            const scelta = sceltaConducente ?? {};
            if (!['automatica', 'manuale', 'titolare'].includes(scelta.modalita)) {
              const error = new Error('Selezionare una modalita di assegnazione conducente');
              error.code = 'CONDUCENTE_SCELTA_RICHIESTA';
              error.status = 409;
              throw error;
            }
            await assegnaConducente(client, {
              operatoreId: Number(req.user.id),
              veicoloId: Number(pRow.veicolo_id),
              corsaId: Number(corsa.id),
              inizio: ciclo.inizio,
              fine: ciclo.fine,
              modalita: scelta.modalita,
              ...(scelta.modalita === 'titolare'
                ? { conducenteId: Number(req.user.id) }
                : scelta.conducenteId == null
                  ? {}
                  : { conducenteId: scelta.conducenteId }),
              ...(scelta.confermaDeroga == null ? {} : { confermaDeroga: scelta.confermaDeroga }),
              ...(scelta.motivoDeroga == null ? {} : { motivoDeroga: scelta.motivoDeroga }),
              ...(scelta.confermaDeroga === true
                ? { autorizzatoreId: Number(req.user.id) }
                : {})
            });
          }
          prenotazioneEffettuata = true; 
        }
        
        // Aggiorniamo il pending con il nuovo ID corsa corretto
        await client.query(`UPDATE pending SET corsa_id = $1 WHERE id = $2`, [corsa.id, pRow.id]);
      }

      if (!corsa) throw new Error("Impossibile recuperare o creare la corsa");

      // 🛠️ AGGIORNAMENTO FORZATO DEGLI INDIRIZZI REALI NELLA TABELLA CORSE
      // Gli indirizzi della missione condivisa non vanno sovrascritti
      // con quelli del nuovo passeggero agganciato.
      if (!isNccCondivisa || primaNccCondivisibile) {
        await client.query(
          `UPDATE corse
           SET origine_address = $1,
               destinazione_address = $2
           WHERE id = $3`,
          [pRow.origine_address, pRow.destinazione_address, corsa.id]
        );
      }

      // PRODUCTION_WALLET_ACCEPTANCE_INTEGRITY_V3
      // Conserva il riferimento prima di sostituire
      // l'oggetto corsa con il risultato PostgreSQL.
      const prenotazioneCreataInternamenteId =
        corsa.prenotazioneCreataId ?? null;

      let nuovaPrenotazione = null;
      if (!prenotazioneEffettuata) {
          console.log(`🎟 [ACCETTA] Effettuazione prenotazione per corsa ID: ${corsa.id}, posti: ${pRow.posti_richiesti}`);
          nuovaPrenotazione = await prenotaCorsa(
             corsa, pRow.cliente_id, pRow.posti_richiesti, segmenti, client,
             {
               ar_group_id: pRow.ar_group_id ?? null,
               ar_tratta: pRow.ar_tratta ?? null
             }
           );
      }
      const nuoveFermate = [
        {
          indirizzo: pRow.origine_address,
          lat: pRow.origine_lat,
          lon: pRow.origine_lon,
          tipo: 'ritiro',
          cliente_id: pRow.cliente_id
        },
        {
          indirizzo: pRow.destinazione_address,
          lat: pRow.destinazione_lat,
          lon: pRow.destinazione_lon,
          tipo: 'rilascio',
          cliente_id: pRow.cliente_id
        }
      ];

      const updateCorsaRes = await client.query(
        `UPDATE corse 
         SET fermate_pianificate = COALESCE(fermate_pianificate, '[]'::jsonb) || $1::jsonb 
         WHERE id = $2
         RETURNING *`,
        [JSON.stringify(nuoveFermate), corsa.id]
      );
      corsa = updateCorsaRes.rows[0];

      // Cache aggiornata dopo COMMIT.

      // Usa l'ID effettivamente restituito dall'INSERT, evitando selezioni ambigue.
      // Per i percorsi legacy che creano internamente la prenotazione resta il fallback.
      let prenotazioneId =
        nuovaPrenotazione?.id ??
        (pRow.tipo_corsa === 'privata'
          ? prenotazioneCreataInternamenteId
          : null) ??
        null;
      // La prima condivisibile crea la prenotazione dentro createCorsaFromPending.
      // Recupera il riferimento deterministico dello snapshot Modello A,
      // non l'ultima prenotazione del cliente (potenzialmente ambigua).
      if (prenotazioneId == null && primaNccCondivisibile) {
        const origineId = Number(corsa.prenotazione_origine_id);
        if (!Number.isSafeInteger(origineId) || origineId <= 0) {
          const error = new Error('Modello A: prima prenotazione non collegata alla corsa');
          error.code = 'NCC_MODEL_A_PAYMENT_INVALID';
          throw error;
        }
        prenotazioneId = origineId;
      }
      if (prenotazioneId == null && !isNccCondivisa) {
        const prenotazioneRes = await client.query(
          `SELECT id FROM prenotazioni WHERE cliente_id=$1 AND corsa_id=$2 ORDER BY id DESC LIMIT 1`,
          [pRow.cliente_id, corsa.id]
        );
        prenotazioneId = prenotazioneRes.rows[0]?.id;
      }

      let prezzoConfermato = pRow.prezzo;

      // PRODUCTION_WALLET_ACCEPTANCE_INTEGRITY_V1
      const walletAcceptance = String(
        pRow.payment_intent_id || ''
      ).startsWith('wallet_');

      if(walletAcceptance) {

        const failWallet = code => {
          throw Object.assign(
            new Error(code),
            {status:409,code}
          );
        };

        if(
          isPopBus ||
          pRow.tipo_corsa !== 'privata' ||
          corsa.tipo_corsa !== 'privata' ||
          pRow.ar_group_id != null ||
          pRow.ar_tratta != null ||
          pRow.ar_vincolata === true
        ) {
          failWallet('WALLET_ACCEPTANCE_SERVICE_UNSUPPORTED');
        }

        // PRODUCTION_WALLET_ACCEPTANCE_INTEGRITY_V2
        const exactBookingId =
          nuovaPrenotazione?.id ??
          prenotazioneCreataInternamenteId;

        if (
          !Number.isSafeInteger(Number(exactBookingId)) ||
          Number(exactBookingId) <= 0 ||
          String(exactBookingId) !== String(prenotazioneId)
        ) {
          failWallet('WALLET_ACCEPTANCE_BOOKING_REQUIRED');
        }

        const exactBooking = await client.query(
          `SELECT id, cliente_id, corsa_id,
                   ar_group_id, ar_tratta
            FROM public.prenotazioni
            WHERE id=$1
            FOR UPDATE NOWAIT`,
          [exactBookingId]
        );

        const exactRow = exactBooking.rows[0];

        if (
          exactBooking.rowCount !== 1 ||
          String(exactRow.cliente_id) !== String(pRow.cliente_id) ||
          String(exactRow.corsa_id) !== String(corsa.id) ||
          exactRow.ar_group_id != null ||
          exactRow.ar_tratta != null
        ) {
          failWallet('WALLET_ACCEPTANCE_BOOKING_MISMATCH');
        }

        const reference = String(pRow.request_id || '');

        if(
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference) ||
          pRow.payment_intent_id !== 'wallet_'+reference
        ) {
          failWallet('WALLET_ACCEPTANCE_REFERENCE_INVALID');
        }

        const owner = await client.query(
          'SELECT id FROM public.utente WHERE id=$1 FOR UPDATE NOWAIT',
          [pRow.cliente_id]
        );

        if(owner.rowCount !== 1) {
          failWallet('WALLET_ACCEPTANCE_OWNER_NOT_FOUND');
        }

        const ledger = await client.query(
          `SELECT id,utente_id,tipo,importo,
                   importo = -$2::numeric AS amount_matches,
                   importo < 0 AS negative_amount
            FROM public.transazioni_wallet
            WHERE riferimento_id=$1
              AND tipo IN ('pagamento_corsa','RIMBORSO_CORSA')`,
          [reference,pRow.prezzo]
        );

        const debits = ledger.rows.filter(
          r=>r.tipo==='pagamento_corsa'
        );

        const refunds = ledger.rows.filter(
          r=>r.tipo==='RIMBORSO_CORSA'
        );

        if(debits.length !== 1) {
          failWallet('WALLET_ACCEPTANCE_DEBIT_CONFLICT');
        }

        if(refunds.length !== 0) {
          failWallet('WALLET_ACCEPTANCE_ALREADY_REFUNDED');
        }

        const debit = debits[0];

        if(String(debit.utente_id) !== String(pRow.cliente_id)) {
          failWallet('WALLET_ACCEPTANCE_OWNER_CONFLICT');
        }

        if(debit.amount_matches !== true ||
           debit.negative_amount !== true) {
          failWallet('WALLET_ACCEPTANCE_AMOUNT_CONFLICT');
        }

        const frozen = await client.query(
          `UPDATE public.prenotazioni
            SET prezzo_totale=$1::numeric
            WHERE id=$2
              AND cliente_id=$3
              AND corsa_id=$4
              AND ar_group_id IS NULL
              AND ar_tratta IS NULL
              AND (
                prezzo_totale IS NULL OR
                prezzo_totale=$1::numeric
              )
            RETURNING prezzo_totale`,
          [
            pRow.prezzo,
            prenotazioneId,
            pRow.cliente_id,
            corsa.id
          ]
        );

        if(frozen.rowCount !== 1) {
          failWallet('WALLET_ACCEPTANCE_BOOKING_AMOUNT_CONFLICT');
        }

        prezzoConfermato = frozen.rows[0].prezzo_totale;
        // PRODUCTION_WALLET_ACCEPTANCE_INTEGRITY_V41
        nuovaPrenotazione = {
          ...exactRow,
          prezzo_totale: prezzoConfermato
        };

      }
      // MODELLO A: controlli di coerenza economica prima di registrare il pagamento.
      // La prenotazione (anche se creata internamente da createCorsaFromPending)
      // deve aver già congelato il totale e ricalcolato tutte le quote.
      if (!isPopBus && pRow.tipo_corsa === 'condivisa') {
        if (!prenotazioneId) {
          const error = new Error('Modello A: prenotazione non trovata dopo accettazione');
          error.code = 'NCC_MODEL_A_PAYMENT_INVALID';
          throw error;
        }
        const { rows: quoteRows } = await client.query(`
          SELECT pr.prezzo_totale, c.prezzo_fisso, c.prenotazione_origine_id
          FROM prenotazioni pr JOIN corse c ON c.id = pr.corsa_id
          WHERE pr.id = $1 AND c.id = $2
        `, [prenotazioneId, corsa.id]);
        const dati = quoteRows[0];
        const quotaCent = dati?.prezzo_totale == null ? NaN : Math.round(Number(dati.prezzo_totale) * 100);
        const fissoCent = dati?.prezzo_fisso == null ? NaN : Math.round(Number(dati.prezzo_fisso) * 100);
        const preventivoCent = pRow.prezzo == null ? NaN : Math.round(Number(pRow.prezzo) * 100);
        // Diagnostica Modello A: valori letti nella stessa transazione, prima del rollback.
        // Non altera prezzi, autorizzazioni Stripe o logica di validazione.
        console.log('🔬 [MODELLO A CHECK]', {
          pending_id: pRow.id,
          corsa_id: corsa.id,
          prenotazione_id: prenotazioneId,
          tratta_id: pRow.tratta_id,
          quota_calcolata: dati?.prezzo_totale ?? null,
          prezzo_fisso: dati?.prezzo_fisso ?? null,
          preventivo_autorizzato: pRow.prezzo ?? null,
          quotaCent,
          fissoCent,
          preventivoCent,
          differenzaCent: Number.isFinite(quotaCent) && Number.isFinite(preventivoCent)
            ? quotaCent - preventivoCent : null,
          origineId: dati?.prenotazione_origine_id ?? null,
          quotaNonValida: !Number.isSafeInteger(quotaCent) || quotaCent <= 0,
          fissoNonValido: !Number.isSafeInteger(fissoCent) || fissoCent <= 0,
          preventivoInsufficiente: !Number.isSafeInteger(preventivoCent) || preventivoCent < quotaCent,
          origineNonValida: !Number.isInteger(Number(dati?.prenotazione_origine_id)),
          start_offset: pRow.start_offset,
          end_offset: pRow.end_offset,
          km_da_offset: Number.isFinite(Number(pRow.start_offset)) && Number.isFinite(Number(pRow.end_offset))
            ? (Number(pRow.end_offset) - Number(pRow.start_offset)) / 1000 : null
        });
        if (!Number.isSafeInteger(quotaCent) || quotaCent <= 0 ||
            !Number.isSafeInteger(fissoCent) || fissoCent <= 0 ||
            !Number.isSafeInteger(preventivoCent) || preventivoCent < quotaCent ||
            !Number.isInteger(Number(dati.prenotazione_origine_id))) {
          const error = new Error('Modello A: preventivo/autorizzazione insufficiente o snapshot non valido; ripetere la ricerca');
          error.code = 'NCC_MODEL_A_PAYMENT_INVALID';
          throw error;
        }
        if (!pRow.payment_intent_id || String(pRow.payment_intent_id).startsWith('wallet_')) {
          const error = new Error('Modello A: autorizzazione Stripe obbligatoria');
          error.code = 'NCC_MODEL_A_PAYMENT_INVALID';
          throw error;
        }
        prezzoConfermato = dati.prezzo_totale;
        const pi = await stripe.paymentIntents.retrieve(String(pRow.payment_intent_id));
        if (pi.status !== 'requires_capture' || Number(pi.amount_capturable) < quotaCent ||
            Number(pi.amount) !== preventivoCent) {
          const error = new Error('Modello A: Stripe non autorizzato o importo insufficiente');
          error.code = 'NCC_MODEL_A_PAYMENT_INVALID';
          throw error;
        }
      }

       // Solo la prima prenotazione ACCETTATA del ritorno fissa l'orario.
       // Se il controllo Stripe o Modello A fallisce, il rollback annulla tutto.
       if (ritornoFlessibile) {
         if (!Number.isSafeInteger(Number(prenotazioneId)) || Number(prenotazioneId) <= 0) {
           const error = new Error('NCC ritorno: prima prenotazione non creata');
           error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
           throw error;
         }
         const aggiornamento = await client.query(`
           UPDATE public.corse_tratte
           SET stato_temporale='programmato', partenza_prevista=$2,
               arrivo_previsto=$3, prima_prenotazione_id=$4
           WHERE id=$1 AND stato_temporale='flessibile'
             AND partenza_prevista IS NULL AND prima_prenotazione_id IS NULL
           RETURNING id
         `, [ritornoFlessibile.trattaId, ritornoFlessibile.partenza,
             ritornoFlessibile.arrivo, prenotazioneId]);
         if (aggiornamento.rowCount !== 1) {
           const error = new Error('NCC ritorno: programmazione concorrente, ripetere la ricerca');
           error.code = 'NCC_SHARED_COURSE_UNAVAILABLE';
           throw error;
         }
         const { rows: aggiornata } = await client.query(
           'SELECT * FROM public.corse_tratte WHERE id=$1', [ritornoFlessibile.trattaId]);
         tratteDaAggiornare.push(aggiornata[0]);
       }

      if (pRow.payment_intent_id && prenotazioneId) {
        const paymentWrite = await client.query(
          `INSERT INTO pagamenti (prenotazione_id, importo, stato, stripe_payment_intent, corsa_id, updated_at)
            VALUES ($1, $2, 'autorizzazione', $3, $4, NOW())
            ON CONFLICT (stripe_payment_intent) 
            DO UPDATE SET prenotazione_id = $1, corsa_id = $4
            WHERE pagamenti.stato = 'autorizzazione'
              AND (pagamenti.prenotazione_id IS NULL OR pagamenti.prenotazione_id = EXCLUDED.prenotazione_id)
              AND (pagamenti.corsa_id IS NULL OR pagamenti.corsa_id = EXCLUDED.corsa_id)
              AND (
                left(EXCLUDED.stripe_payment_intent,7) <> 'wallet_'
                OR pagamenti.importo = EXCLUDED.importo
              )`,
          [prenotazioneId, pRow.prezzo, pRow.payment_intent_id, corsa.id]
        );
        if (paymentWrite.rowCount !== 1) throw Object.assign(new Error('PaymentIntent non associabile alla prenotazione'), {status:409,code:'NCC_PAYMENT_OWNERSHIP_CONFLICT'});
      }

      await client.query(
        `INSERT INTO chat_threads (corsa_id, cliente_id, driver_id, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT DO NOTHING`,
        [corsa.id, pRow.cliente_id, driverId]
      );

      notificheDaInviare.push({ p: pRow, corsa, driverId, driverNome, prezzoConfermato });
    }

    await client.query('COMMIT');committed=true;
     console.log(`✅ [ACCETTA SUCCESS] Richiesta ${id} accettata con successo.`);
     for (const tratta of tratteDaAggiornare) {
       try { await upsertTratta(tratta, false); }
       catch (err) { console.error('[CACHE TRATTA POSTCOMMIT]', err.message); }
     }
    
    const io = getIO();
    for (const data of notificheDaInviare) {
      const { p, corsa, driverId, driverNome, prezzoConfermato } = data;
      upsertCorsa(corsa);CacheManager.corsa.update(corsa);
      const corsaCompleta = { ...corsa, corsa_id: corsa.id, veicolo_id: p.veicolo_id, pending_id: p.id, origine: { lat: p.origine_lat, lon: p.origine_lon }, destinazione: { lat: p.destinazione_lat, lon: p.destinazione_lon } };
      
      io.to(`autista_${driverId}`).emit('pending_update', { id: p.id, stato: 'accettata', corsa: corsaCompleta });
      io.to(`autista_${driverId}`).emit('nuova_corsa', corsaCompleta);
      io.to(`cliente_${p.cliente_id}`).emit('pending_update', { id: p.id, stato: 'accettata', corsa_id: corsa.id });
      
      await notifyUser(p.cliente_id, { 
        type: 'pending', 
        ...clientRideAcceptedCopy(p, { driverName: driverNome, rideId: corsa.id, confirmedPrice: prezzoConfermato }),
        role: 'cliente',
        data: { corsaId: corsa.id }
      });
    }

    res.json({ ok: true });
  } catch (err) {
    if(committed){console.error('[PENDING POSTCOMMIT]',err.message);return res.json({ok:true,notifica_inviata:false});}
    await client.query('ROLLBACK');
    console.error(`❌ [ACCETTA ERRORE CRITICO] Fallita elaborazione ID ${id}:`, err.message);
    console.error(err.stack);

    try {
      // Errori di validazione/routing della missione NCC: non rifiutare
      // definitivamente il pending dopo il rollback; consentire un nuovo tentativo.
      if (![
        'NCC_MISSION_GEO_INVALID',
        'NCC_MODEL_A_PAYMENT_INVALID',
        'NCC_SHARED_COURSE_UNAVAILABLE',
        'VEHICLE_COMMITMENT_CONFLICT',
        'CONDUCENTE_DEROGA_RICHIESTA',
        'CONDUCENTE_NON_DISPONIBILE',
        'CONDUCENTE_CONFLITTO',
        'CONDUCENTE_SCELTA_RICHIESTA',
        'MODALITA_ASSEGNAZIONE_NON_CONSENTITA',
        'NCC_CICLO_OPERATIVO_INVALIDO'
      ].includes(err.code)) {

// PRODUCTION_WALLET_REJECTION_V2
await pool.query(`
  UPDATE public.pending
  SET stato = 'rifiutata'
  WHERE id = $1
    AND stato = 'pending'
    AND (
      payment_intent_id IS NULL
      OR (left(payment_intent_id,7) <> 'wallet_' AND left(payment_intent_id,5) <> 'wext:')
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.transazioni_wallet w
      WHERE w.tipo = 'pagamento_corsa'
        AND w.riferimento_id = pending.request_id::text
    )
`, [id]);
      }
    } catch (cleanupErr) {
      console.error('❌ Impossibile pulire lo stato della richiesta fallita:', cleanupErr);
    }

    const erroriConflitto = [
      'NCC_SHARED_COURSE_UNAVAILABLE',
      'VEHICLE_COMMITMENT_CONFLICT',
      'NCC_MISSION_GEO_INVALID',
      'CONDUCENTE_DEROGA_RICHIESTA',
      'CONDUCENTE_NON_DISPONIBILE',
      'CONDUCENTE_CONFLITTO',
      'CONDUCENTE_SCELTA_RICHIESTA',
        'MODALITA_ASSEGNAZIONE_NON_CONSENTITA',
      'NCC_CICLO_OPERATIVO_INVALIDO'
    ];
    res.status(erroriConflitto.includes(err.code) ? 409 : 400).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {})
    });
  } finally {
    if (!clientReleased) client.release();
  }
});

export { router as pendingRouter };