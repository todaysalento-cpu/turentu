import { walletOperationalTestEnabled,inspectExtendedBookingQuoteTx } from '../payments/wallet-extended-operational.service.js';
import { lockCommercialVehicle } from '../production-guard/production-guard.repository.js';
import { maggioraTotalePerRiempimento, piccoCondivisa } from '../../utils/maggiorazione-riempimento.js';
import { pool } from '../../db/db.js';
import { CacheManager } from '../../utils/cacheManager.js';
import { calcolaPicco } from '../../utils/occupazione.util.js';
import { ripartisciCondivisaModelloA } from '../../utils/pricing.util.js';

const COMMISSIONE_TURENTU = 0.15;
const arrotondaEuro = value => Math.round((value + Number.EPSILON) * 100) / 100;
const arrotondaEuroSuperiore = value => Math.ceil(value * 100 - 1e-9) / 100;

// Questa funzione opera nella stessa transazione e sotto il FOR UPDATE di corse.
// NON usare il fallback storico di getTariffe per congelare un prezzo commerciale.
async function applicaModelloA(client, current, prenotazione, prenotazioniPrecedenti, options) {
  const corsaId = Number(current.id);
  let prezzoFisso = current.prezzo_fisso == null ? null : Number(current.prezzo_fisso);
  let origineId = current.prenotazione_origine_id == null
    ? null : Number(current.prenotazione_origine_id);

  const primoPreventivo = prezzoFisso === null;
  const base = Number(primoPreventivo ? options.baseCondivisaRiempimento : current.base_condivisa_riempimento);
  const percentuale = Number(primoPreventivo
    ? options.percentualeCondivisaRiempimento : current.percentuale_condivisa_riempimento);
  const ricalcolaRiempimento = base > 0 && percentuale > 0;

  if (primoPreventivo) {
    // Una corsa condivisa gi├á prenotata senza snapshot non pu├▓ essere
    // convertita silenziosamente: i pagamenti precedenti usano il legacy.
    if (prenotazioniPrecedenti.length > 0 || origineId !== null) {
      throw new Error(`Modello A: corsa ${corsaId} preesistente senza prezzo fisso; migrazione necessaria`);
    }

    if (!ricalcolaRiempimento) {
      const distanza = Number(current.distanza);
      const avvicinamento = Number(current.km_avvicinamento);
      const ritorno = Number(current.km_riposizionamento);
      if (![distanza, avvicinamento, ritorno].every(Number.isFinite) ||
          distanza <= 0 || avvicinamento < 0 || ritorno < 0) {
        throw new Error(`Modello A: distanze operative non valide per corsa ${corsaId}`);
      }

      const { rows: tariffe } = await client.query(`
        SELECT id, euro_km FROM tariffe
        WHERE veicolo_id = $1 AND tipo = 'standard' AND euro_km > 0
        ORDER BY id DESC LIMIT 1
      `, [current.veicolo_id]);
      if (!tariffe.length) {
        throw new Error(`Modello A: tariffa standard non disponibile per veicolo ${current.veicolo_id}`);
      }
      const euroKm = Number(tariffe[0].euro_km);
      if (!Number.isFinite(euroKm) || euroKm <= 0) {
        throw new Error(`Modello A: tariffa chilometrica non valida per veicolo ${current.veicolo_id}`);
      }

      const costoBase = arrotondaEuro((distanza + avvicinamento + ritorno) * euroKm);
      if (!Number.isFinite(costoBase) || costoBase <= 0) {
        throw new Error(`Modello A: costo missione non valido per corsa ${corsaId}`);
      }
      prezzoFisso = arrotondaEuroSuperiore(costoBase / (1 - COMMISSIONE_TURENTU));
    }
    origineId = Number(prenotazione.id);

    if (!ricalcolaRiempimento) await client.query(`
      UPDATE corse SET prezzo_fisso = $2, prenotazione_origine_id = $3
      WHERE id = $1 AND prezzo_fisso IS NULL
    `, [corsaId, prezzoFisso, origineId]);
  } else if (!Number.isFinite(prezzoFisso) || prezzoFisso <= 0 ||
             !Number.isInteger(origineId) || origineId <= 0) {
    throw new Error(`Modello A: snapshot incompleto per corsa ${corsaId}`);
  }

  const { rows: prenotazioni } = await client.query(`
    SELECT id, km_utente, posti_richiesti, tratta_id, start_offset, end_offset
    FROM prenotazioni WHERE corsa_id = $1 ORDER BY id
  `, [corsaId]);
  const prima = prenotazioni.find(p => Number(p.id) === origineId);
  if (!prima) throw new Error(`Modello A: prenotazione origine ${origineId} non trovata`);
  const kmPrima = Number(prima.km_utente);

  if (ricalcolaRiempimento) {
    const picco = piccoCondivisa(prenotazioni);
    prezzoFisso = maggioraTotalePerRiempimento(base, percentuale, picco, Number(current.posti_totali));
  }

  const ripartizione = ripartisciCondivisaModelloA({
    costoCommercialeMissione: prezzoFisso,
    kmPrimaPrenotazione: kmPrima,
    prenotazioni: prenotazioni.map(p => ({
      id: p.id, km: Number(p.km_utente), posti: Number(p.posti_richiesti)
    }))
  });

  if (ricalcolaRiempimento && !primoPreventivo) {
    const { rows: pagamenti } = await client.query(
      'SELECT prenotazione_id, importo, stato FROM pagamenti WHERE corsa_id=$1 FOR UPDATE', [corsaId]);
    const importi = new Map(pagamenti.map(p => [Number(p.prenotazione_id), p]));
    for (const quota of ripartizione.prenotazioni) {
      if (Number(quota.id) === Number(prenotazione.id)) continue;
      const pagamento = importi.get(Number(quota.id));
      const autorizzato = Math.round(Number(pagamento?.importo) * 100);
      const proposto = Math.round(quota.prezzoTotale * 100);
      if(process.env.WALLET_EXTENDED_OPERATIONAL_TEST_ENABLED==='true'&&walletOperationalTestEnabled()&&await inspectExtendedBookingQuoteTx(client,Number(quota.id),corsaId,proposto))continue;
      if (!(pagamento?.stato === 'autorizzazione' && autorizzato >= proposto) &&
          !(pagamento?.stato === 'pagato' && autorizzato === proposto)) {
        const errore = new Error('La nuova quota richiede una nuova autorizzazione di pagamento');
        errore.code = 'NCC_MODEL_A_PAYMENT_INVALID';
        throw errore;
      }
    }
  }

  if (ricalcolaRiempimento) {
    await client.query(
      'UPDATE corse SET prezzo_fisso=$2, prenotazione_origine_id=$3, base_condivisa_riempimento=$4, percentuale_condivisa_riempimento=$5 WHERE id=$1',
      [corsaId, prezzoFisso, origineId, base, percentuale]);
  }

  for (const quota of ripartizione.prenotazioni) {
    await client.query(`
      UPDATE prenotazioni SET prezzo_totale = $2 WHERE id = $1 AND corsa_id = $3
    `, [quota.id, quota.prezzoTotale, corsaId]);
  }
  return ripartizione.prenotazioni.find(p => Number(p.id) === Number(prenotazione.id));
}

export async function prenotaCorsa(corsa, clienteId, postiRichiesti, segmenti, client, options = {}) {
  const owned = !client;
  if (owned) client = await pool.connect();
  let committed = false;
  try {
    if (owned) await client.query('BEGIN');
    const posti = Number(postiRichiesti), id = Number(corsa?.id);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(posti) || posti <= 0 || !segmenti) throw new Error('Parametri prenotazione non validi');
    const {rows: corsaRows} = await client.query('SELECT * FROM corse WHERE id=$1 FOR UPDATE', [id]);
    const current = corsaRows[0];
    if (!current || current.stato !== 'prenotabile') throw new Error('Corsa non prenotabile');
    const commercial = await lockCommercialVehicle(client, current.veicolo_id);
    if (!commercial.allowed) throw Object.assign(new Error('Corsa non disponibile commercialmente'), {status:409,code:'COMMERCIAL_RESERVATION_DENIED'});
    const start = Number(segmenti.startIdx), end = Number(segmenti.endIdx);
    const startOffset = Number(segmenti.startOffset ?? segmenti.start_offset);
    const endOffset = Number(segmenti.endOffset ?? segmenti.end_offset);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start ||
        !Number.isFinite(startOffset) || !Number.isFinite(endOffset) || startOffset < 0 || endOffset <= startOffset) {
      throw new Error('Indici e offset devono essere validi e ordinati');
    }
    const condivisaNcc = current.tipo_corsa === 'condivisa';
    const trattaId = condivisaNcc ? Number(segmenti.tratta_id ?? segmenti.trattaId) : null;
    if (condivisaNcc) {
      if (!Number.isSafeInteger(trattaId) || trattaId <= 0) {
        throw new Error('NCC condivisa: tratta_id obbligatorio');
      }
      const { rows: tratte } = await client.query(`
        SELECT id, direzione, stato_temporale, partenza_prevista,
               prima_prenotazione_id
        FROM public.corse_tratte
        WHERE id=$1 AND corsa_id=$2
        FOR SHARE
      `, [trattaId, id]);
      const tratta = tratte[0];
      // Il ritorno flessibile viene validato e bloccato da pending.routes
      // nella medesima transazione, prima di chiamare prenotaCorsa.
      // Questo servizio consente solo l'inserimento della prima prenotazione;
      // la programmazione definitiva resta responsabilit├á del chiamante.
      const programmata = tratta?.stato_temporale === 'programmato' &&
        tratta.partenza_prevista != null;
      const primoRitornoFlessibile = tratta?.direzione === 'ritorno' &&
        tratta.stato_temporale === 'flessibile' &&
        tratta.partenza_prevista == null &&
        tratta.prima_prenotazione_id == null;
      if (!programmata && !primoRitornoFlessibile) {
        throw new Error('NCC condivisa: tratta non valida o non prenotabile');
      }
      // Nessun inserimento diretto di ritorni flessibili con transazione
      // autonoma: serve il controllo temporale e il consolidamento atomico
      // effettuato dal flusso di accettazione pending.
      if (primoRitornoFlessibile && owned) {
        throw new Error('NCC ritorno flessibile: accettazione pending obbligatoria');
      }
      const { rows: legacy } = await client.query(`
        SELECT id FROM prenotazioni WHERE corsa_id=$1 AND tratta_id IS NULL LIMIT 1
      `, [id]);
      if (legacy.length) throw new Error('NCC condivisa: prenotazioni legacy senza tratta, migrazione necessaria');
    }
    const {rows: existing} = await client.query(`SELECT start_offset,end_offset,posti_richiesti
      FROM prenotazioni WHERE corsa_id=$1
        AND ($2::BIGINT IS NULL OR tratta_id=$2::BIGINT)`, [id, trattaId]);
    const intervals = existing.map(p => {
      if (p.start_offset == null || p.end_offset == null) throw new Error('Prenotazioni storiche senza indici: verificare prima di prenotare');
      return {start:p.start_offset,end:p.end_offset,posti:p.posti_richiesti};
    });
    // POPBUS: le riserve temporanee condividono il lock della corsa.
    // In fase di conversione si esclude soltanto la riserva che sta diventando
    // prenotazione: i suoi posti vengono gia' conteggiati qui sotto.
    if (current.tipo_corsa === 'riempimento') {
      const reservationId = options?.popbusRiservaId == null
        ? null : Number(options.popbusRiservaId);
      if (reservationId !== null && (!Number.isSafeInteger(reservationId) || reservationId <= 0)) {
        throw new Error('ID riserva POPBUS non valido');
      }
      if (reservationId !== null) {
        const { rows: ownReservations } = await client.query(`
          SELECT id, cliente_id, posti_richiesti, start_offset, end_offset,
                 start_index_polyline, end_index_polyline, stato, expires_at
          FROM public.popbus_riserve
          WHERE id=$1 AND corsa_id=$2 FOR UPDATE
        `, [reservationId, id]);
        const own = ownReservations[0];
        if (!own || own.stato !== 'riservata' || new Date(own.expires_at) <= new Date() ||
            Number(own.cliente_id) !== Number(clienteId) ||
            Number(own.posti_richiesti) !== posti ||
            Number(own.start_offset) !== startOffset ||
            Number(own.end_offset) !== endOffset ||
            Number(own.start_index_polyline) !== start ||
            Number(own.end_index_polyline) !== end) {
          throw new Error('Riserva POPBUS non valida, scaduta o non coerente');
        }
      }
      const { rows: reserved } = await client.query(`
        SELECT start_offset, end_offset, posti_richiesti
        FROM public.popbus_riserve
        WHERE corsa_id=$1 AND stato='riservata' AND expires_at > NOW()
          AND ($2::BIGINT IS NULL OR id <> $2::BIGINT)
      `, [id, reservationId]);
      for (const r of reserved) {
        intervals.push({start:Number(r.start_offset), end:Number(r.end_offset), posti:Number(r.posti_richiesti)});
      }
    }
    intervals.push({start:startOffset,end:endOffset,posti});
    const picco = calcolaPicco(intervals), capacita = Number(current.posti_totali);
    if (!Number.isInteger(capacita) || capacita <= 0 || picco > capacita) throw new Error(`Capienza insufficiente (${picco}/${capacita})`);
    const km = (endOffset-startOffset)/1000;
    const {rows: inserted} = await client.query(`
      INSERT INTO prenotazioni (corsa_id,cliente_id,posti_richiesti,posti_prenotati,
        start_index_polyline,end_index_polyline,start_offset,end_offset,km_utente,
        lat_salita,lon_salita,lat_discesa,lon_discesa,tratta_id,ar_group_id,ar_tratta,prezzo_riempimento_concordato)
      VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *
    `,[id,clienteId,posti,start,end,startOffset,endOffset,km,segmenti.latSalita ?? null,
      segmenti.lonSalita ?? null,segmenti.latDiscesa ?? null,segmenti.lonDiscesa ?? null,trattaId,
      options.ar_group_id ?? null,options.ar_tratta ?? null, options.prezzoRiempimentoConcordato === true]);

    // Solo NCC condivisa. 'riempimento' (POPBUS) e 'privata' restano invariati.
    if (current.tipo_corsa === 'condivisa') {
      const quota = await applicaModelloA(client, current, inserted[0], existing, options);
      inserted[0].prezzo_totale = quota.prezzoTotale;
    }

    // Campo aggregato legacy: il picco effettivo ├¿ specifico della tratta.
    // La ricerca NCC calcola la disponibilit├á per tratta; non usare questo campo
    // aggregato come prova di disponibilit├á su entrambe le direzioni.
    const {rows: updated} = await client.query(`UPDATE corse SET posti_prenotati=(
      SELECT COALESCE(SUM(posti_richiesti),0) FROM prenotazioni WHERE corsa_id=$1),
      posti_disponibili=posti_totali-$2 WHERE id=$1 RETURNING *`,[id,picco]);
    if (owned) {
      await client.query('COMMIT'); committed=true;
      try { CacheManager.corsa.update({...updated[0],picco_occupazione:picco}); }
      catch(err) {console.error('[PRENOTAZIONE] Cache dopo commit:',err.message);}
    }
    // Con client esterno, il proprietario della transazione aggiorna la cache dopo COMMIT.
    return inserted[0];
  } catch(err) {
    if (owned && !committed) await client.query('ROLLBACK');
    throw err;
  } finally {if (owned) client.release();}
}
