import { Slot } from "../types/booking.types";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { luogoDesideratoValido, puntoRaccolta, useBookingStore } from "../state/booking.store";
import type { PuntoDesiderato } from "../types/booking.types";

import { chiaveCorsaAR, corsaCompatibileAR, dettagliTrattaValidiAR } from "../state/booking.store";

import {
  getWalletPaymentUserId,
  getWalletPaymentAttempt,
  prepareWalletPaymentAttempt,
  assertNoUnresolvedWalletPayment,
  clearResolvedWalletPayment
} from './wallet-payment-guard';

const API_URL = process.env.EXPO_PUBLIC_API_URL;

interface PaymentIntentPayload {
  usaWallet?: boolean;
  type: "privata" | "condivisa" | "riempimento";
  prezzo: number;
  scadenza_conferma_ore?: number;
  prezzo_massimo_popbus?: number;
  wallet_popbus_max?: number;
  slots: Array<Pick<Slot, "id" | "origine" | "destinazione"> & Partial<Slot>>;
  origineDesiderata?: PuntoDesiderato;
  destinazioneDesiderata?: PuntoDesiderato;
}

const isPopbus = (slot: Partial<Slot>): boolean => {
  const raw = slot as Slot & { tipo?: string; tipo_corsa?: string };
  return String(raw.tipo ?? raw.tipo_corsa ?? "").toLowerCase().replace(/[-_\s]/g, "") === "popbus" ||
    String(raw.id ?? "").startsWith("virtual_pop_");
};

function toDesiredPoint(location: { address: string; lat?: number; lng?: number } | null, label: string): PuntoDesiderato {
  if (!location || !location.address?.trim() ||
      location.lat === null || location.lat === undefined ||
      location.lng === null || location.lng === undefined) {
    throw new Error(`Seleziona il punto di ${label} tramite Google Places.`);
  }
  const lat = Number(location.lat);
  const lon = Number(location.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 ||
      (lat === 0 && lon === 0)) {
    throw new Error(`Coordinate del punto di ${label} non valide.`);
  }
  return { lat, lon, address: location.address.trim() };
}

export async function createPaymentIntent(payload: PaymentIntentPayload) {
  try {
    if (!API_URL) throw new Error("EXPO_PUBLIC_API_URL non configurato");
    const booking = useBookingStore.getState();
    // Il checkout singolo non gestisce A/R: usare il servizio dedicato.
    if (booking.viaggioAR) throw new Error("Pagamento A/R non ancora disponibile.");
    if (!Array.isArray(payload.slots) || payload.slots.length !== 1) {
      throw new Error("Il pagamento richiede una sola corsa selezionata.");
    }
    const popbus = isPopbus(payload.slots[0]);
    const selected = Object.values(booking.selectedSlotsMap).find(slot => slot.id === payload.slots[0].id);
    const catalogo = popbus && (selected as any)?.fermate_catalogo_prenotabili === true;
    const quote = selected as any;
    const provisional = catalogo && quote?.punti_da_confermare === true;
    const walletHoldEligible=popbus&&catalogo&&quote?.livello_popbus==='L2'&&quote?.evento_id==null&&quote?.wallet_popbus_eligible===true;
    if (provisional && booking.fermateCatalogoConfermateSlotId !== String(quote.id)) {
      throw new Error("Accetta i punti provvisori prima di proseguire.");
    }
    if(popbus&&payload.usaWallet===true){
      if(!walletHoldEligible)throw new Error('Wallet PopBus non disponibile per questa quotazione.');
      const ceiling=Number(quote.prezzo_massimo_popbus??payload.prezzo);
      if(!Number.isFinite(ceiling)||ceiling<payload.prezzo||payload.wallet_popbus_max!==ceiling)throw new Error('Conferma il credito massimo da riservare.');
    }
    const quotePair = (selected as any)?.fermate_pixel_popbus;
    const catalogPoint = (stop: any, label: string): PuntoDesiderato =>
      toDesiredPoint(stop ? { address: String(stop.nome ?? ''), lat: stop.lat, lng: stop.lon } : null, label);
    const raccoltaProposta = popbus && !catalogo ? puntoRaccolta(selected) : null;
    const raccolta = luogoDesideratoValido(raccoltaProposta) ? raccoltaProposta : null;
    const requestPayload: PaymentIntentPayload = popbus ? {
      ...payload,
       ...(catalogo && {
         punti_da_confermare: provisional, livelli_v3: !!quote.livello_popbus,
         evento_id: quote.evento_id,
         evento_tratta: quote.evento_tratta,
       }),
       origineDesiderata: catalogo ? catalogPoint(quotePair?.salita, 'salita') :
         raccolta ? undefined : toDesiredPoint(booking.pickupLocation, "salita"),
       destinazioneDesiderata: catalogo ? catalogPoint(quotePair?.discesa, 'discesa') :
         toDesiredPoint(booking.dropoffLocation, "discesa"),
    } : {
      ...payload,
      // Non inviare preferenze PopBus residue per privata/condivisa.
      scadenza_conferma_ore: undefined,
      prezzo_massimo_popbus: undefined, wallet_popbus_max: undefined,
      // Le preferenze di ritiro/rilascio Condivisa non sono fermate PIXEL.
      origineDesiderata: String(payload.type) === "condivisa" ? toDesiredPoint(booking.pickupLocation, "salita") : undefined,
      destinazioneDesiderata: String(payload.type) === "condivisa" ? toDesiredPoint(booking.dropoffLocation, "discesa") : undefined,
    };
    // IDs catalogo solo per la coppia della quotazione: il server li verifica di nuovo.
    const matches = (point: PuntoDesiderato | undefined, stop: any) =>
      !!point && !!stop && Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lon)) &&
      Math.abs(Number(point.lat) - Number(stop.lat)) < 0.000001 &&
      Math.abs(Number(point.lon) - Number(stop.lon)) < 0.000001;
    const pickupPoint = raccolta ? toDesiredPoint(raccolta, "salita") : requestPayload.origineDesiderata;
    if (popbus && catalogo && !quote.livello_popbus &&
        matches(pickupPoint, quotePair?.salita) &&
        matches(requestPayload.destinazioneDesiderata, quotePair?.discesa)) {
      const pickupId = Number(quotePair.salita.fermata_id);
      const dropoffId = Number(quotePair.discesa.fermata_id);
      if (Number.isSafeInteger(pickupId) && pickupId > 0 &&
          Number.isSafeInteger(dropoffId) && dropoffId > 0 && pickupId !== dropoffId) {
        (requestPayload as any).origine_fermata_id = pickupId;
        (requestPayload as any).destinazione_fermata_id = dropoffId;
      } else {
        throw new Error('Coppia catalogo non valida: ripeti la ricerca.');
      }
    }
    const salita = raccolta ? toDesiredPoint(raccolta, "salita") : requestPayload.origineDesiderata;
    if (popbus && salita?.lat === requestPayload.destinazioneDesiderata?.lat &&
        salita?.lon === requestPayload.destinazioneDesiderata?.lon) {
      throw new Error("Il punto di salita deve essere diverso dal punto di discesa.");
    }
    console.log("🚀 PAYMENT INTENT URL:", `${API_URL}/api/booking/payment-intent`);
    console.log("📦 PAYMENT INTENT:", { tipo: popbus ? "popbus" : "ordinaria", slots: requestPayload.slots.length });


    // MOBILE_PAYMENT_API_GUARD_V1

    const userId = await getWalletPaymentUserId();

    let body = JSON.stringify(requestPayload);
    let idempotencyKey: string | undefined;

    if(requestPayload.usaWallet === true) {

      if(
        (popbus && !walletHoldEligible) ||
        requestPayload.type !== 'privata' ||
        requestPayload.slots.length !== 1
      ) {
        throw Object.assign(
          new Error('Wallet non disponibile per questa corsa.'),
          {code:'WALLET_SERVICE_UNSUPPORTED'}
        );
      }

      const attempt = await prepareWalletPaymentAttempt(
        userId,body
      );

      body = attempt.body;
      idempotencyKey = attempt.key;

    } else {

      await assertNoUnresolvedWalletPayment(userId);
    }

    return await sendProtectedPayment(
      userId,body,idempotencyKey
    );

  } catch (err) {
    console.error("❌ createPaymentIntent ERROR:", err);
    throw err;
  }
}

async function sendProtectedPayment(
  userId: string,
  body: string,
  idempotencyKey?: string
) {

  if(!API_URL) {
    throw new Error('API non configurata');
  }

  const token = await AsyncStorage.getItem('token');

  if(!token) {
    throw new Error('Sessione scaduta');
  }

  if(await getWalletPaymentUserId() !== userId) {
    throw Object.assign(
      new Error('Sessione cliente modificata'),
      {code:'WALLET_SESSION_CHANGED'}
    );
  }

  const controller = new AbortController();

  const timeout = setTimeout(
    ()=>controller.abort(),
    45000
  );

  try {

    const res = await fetch(
      `${API_URL}/api/booking/payment-intent`,
      {
        method:'POST',
        headers:{
          'Content-Type':'application/json',
          Authorization:`Bearer ${token}`,
          ...(idempotencyKey ? {
            'Idempotency-Key':idempotencyKey
          } : {})
        },
        body,
        signal:controller.signal
      }
    );

    const raw = await res.text();

    let data: any;

    try {
      data = JSON.parse(raw);
    } catch {
      throw Object.assign(
        new Error('Risposta server non valida'),
        {code:'PAYMENT_RESPONSE_INVALID'}
      );
    }

    if(!res.ok) {

      throw Object.assign(
        new Error(
          data?.error ||
          data?.message ||
          'Pagamento non disponibile'
        ),
        {
          status:res.status,
          code:data?.code,
          requestId:data?.requestId
        }
      );
    }

    if(idempotencyKey) {
      const expectedHold=String(JSON.parse(body)?.slots?.[0]?.id??'').startsWith('virtual_pop_catalogo_');
      const sent=JSON.parse(body);
      const expectedAmount=Number(expectedHold?sent.wallet_popbus_max:sent.prezzo);
      if(!Number.isFinite(expectedAmount)||Math.round(expectedAmount*100)!==Math.round(Number(data?.importoAutorizzato)*100))
        throw Object.assign(new Error('Importo Wallet da verificare'),{code:'WALLET_RESPONSE_UNCERTAIN'});

      if(
        (expectedHold ? data?.creditoRiservato!==true||data?.pagatoConWallet!==false : data?.pagatoConWallet!==true||data?.creditoRiservato===true) ||
        data?.clientSecret !== null ||
        typeof data?.requestId !== 'string' ||
        typeof data?.importoAutorizzato !== 'number' ||
        !Number.isFinite(data.importoAutorizzato) ||
        data.importoAutorizzato <= 0 ||
        !Array.isArray(data?.pending) ||
        data.pending.length !== 1
      ) {
        throw Object.assign(
          new Error('Esito Wallet da verificare'),
          {code:'WALLET_RESPONSE_UNCERTAIN'}
        );
      }

      const pending = data.pending[0];

      if(
        String(pending.cliente_id) !== userId ||
        pending.request_id !== data.requestId ||
        pending.payment_intent_id !==
          (expectedHold ? 'popbus_hold:' : 'wallet_')+data.requestId ||
        !(expectedHold ? ['in_attesa','in_lavorazione','convertita'] : ['pending','accettata']).includes(pending.stato) ||
        Math.round(Number(pending.prezzo)*100) !== Math.round(Number(sent.prezzo)*100) ||
        (expectedHold&&Math.round(Number(pending.prezzo_massimo_autorizzato)*100)!==Math.round(data.importoAutorizzato*100))
      ) {
        throw Object.assign(
          new Error('Riferimento Wallet da verificare'),
          {code:'WALLET_RESPONSE_UNCERTAIN'}
        );
      }
    }


    return idempotencyKey ? {
      ...data,
      walletVerification:{
        userId,
        key:idempotencyKey
      }
    } : data;

  } finally {
    clearTimeout(timeout);
  }
}


// MOBILE_WALLET_STATUS_V1
// Il recupero consulta lo stato: non invia pagamenti.

export async function recoverWalletPayment() {

  if(!API_URL) {
    throw new Error('API non configurata');
  }

  const userId = await getWalletPaymentUserId();

  const attempt = await getWalletPaymentAttempt(userId);

  if(!attempt) {
    throw Object.assign(
      new Error('Nessun pagamento Wallet da verificare'),
      {code:'WALLET_ATTEMPT_NOT_FOUND'}
    );
  }

  const token = await AsyncStorage.getItem('token');

  if(!token) {
    throw new Error('Sessione scaduta');
  }

  if(await getWalletPaymentUserId() !== userId) {
    throw new Error('Sessione cliente modificata');
  }

  const controller = new AbortController();

  const timeout = setTimeout(
    ()=>controller.abort(),
    15000
  );

  try {

    const res = await fetch(
      `${API_URL}/api/booking/payment-status/${encodeURIComponent(attempt.key)}`,
      {
        method:'GET',
        headers:{
          Authorization:`Bearer ${token}`,
          'Cache-Control':'no-cache'
        },
        signal:controller.signal
      }
    );

    const status = await res.json();

    if(!res.ok) {
      throw Object.assign(
        new Error(
          status?.error ||
          'Verifica temporaneamente non disponibile'
        ),
        {
          status:res.status,
          code:status?.code
        }
      );
    }

    if(await getWalletPaymentUserId() !== userId) {
      throw new Error('Sessione cliente modificata');
    }

    const saved=JSON.parse(attempt.body);
    const expectedHold=String(saved?.slots?.[0]?.id??'').startsWith('virtual_pop_catalogo_');
    if(expectedHold&&['credito_riservato','credito_acquisito'].includes(status.stato)){
      const amount=Number(status.importoCents);
      if(status.definitivo!==true||status.metodo!=='wallet_hold'||status.idempotencyKey!==attempt.key
        ||typeof status.requestId!=='string'||!Number.isSafeInteger(amount)||amount<=0||Math.round(Number(saved.wallet_popbus_max)*100)!==amount
        ||!Number.isSafeInteger(Number(status.richiestaId))||Number(status.richiestaId)<=0||status.pagatoConWallet!==false
        ||(status.stato==='credito_riservato'?status.creditoRiservato!==true||!['in_attesa','in_lavorazione','convertita'].includes(status.requestState):
          status.creditoRiservato!==false||status.requestState!=='convertita'||!Number.isSafeInteger(status.importoAddebitatoCents)||status.importoAddebitatoCents<Math.round(Number(saved.prezzo)*100)||status.importoAddebitatoCents>amount)){
        throw new Error('Risposta finanziaria non verificabile');
      }
      return {data:{creditoRiservato:status.stato==='credito_riservato',creditoAcquisito:status.stato==='credito_acquisito',
        pagatoConWallet:false,clientSecret:null,importoAutorizzato:amount/100,importoAddebitato:status.stato==='credito_acquisito'?status.importoAddebitatoCents/100:undefined,requestId:status.requestId,
        pending:[{id:status.richiestaId,stato:status.requestState,conferma_entro:status.confermaEntro}],
        walletVerification:{userId,key:attempt.key}},userId,key:attempt.key};
    }
    if(expectedHold&&status.stato==='completata')throw new Error('Metodo della ricevuta inatteso');
    if(status.stato !== 'completata') {

      const messages: Record<string,string> = {
        non_trovata:
          'Pagamento non ancora individuato. Non effettuare un nuovo pagamento.',
        in_elaborazione:
          'Pagamento in elaborazione. Riprova tra poco.',
        da_riconciliare:
          'Pagamento in verifica amministrativa.',
        rilascio_in_attesa:'Richiesta PopBus scaduta. Credito in attesa di rilascio.',
        annullamento_in_attesa:'Annullamento PopBus richiesto. Attendi il rilascio del credito.',
        credito_rilasciato:'Credito Wallet liberato. Chiudi il tentativo prima di proseguire.',
        rimborso_in_attesa:
          'Richiesta scaduta. Rimborso in attesa.',
        rimborsata:
          'Pagamento rimborsato. La chiusura del tentativo deve essere confermata.'
      };

      throw Object.assign(
        new Error(
          messages[status.stato] ||
          'Esito del pagamento da verificare'
        ),
        {
          code:'WALLET_STATUS_'+String(status.stato),
          paymentStatus:status
        }
      );
    }

    if(
      status.definitivo !== true ||
      status.metodo !== 'wallet' ||
      status.pagatoConWallet !== true ||
      !Number.isSafeInteger(status.importoCents) ||
      status.importoCents <= 0 ||
      typeof status.requestId !== 'string' ||
      !Number.isSafeInteger(Number(status.pendingId)) ||
      Number(status.pendingId) <= 0 ||
      !['pending','accettata'].includes(
        status.pendingStatus
      )
    ) {
      throw new Error(
        'Risposta finanziaria non verificabile'
      );
    }

    const data = {
      pagatoConWallet:true,
      clientSecret:null,
      importoAutorizzato:status.importoCents/100,
      requestId:status.requestId,
      pending:[{
        id:status.pendingId,
        stato:status.pendingStatus,
        conferma_entro:status.expiresAt
      }],
      walletVerification:{
        userId,
        key:attempt.key
      }
    };

    return {
      data,
      userId,
      key:attempt.key
    };

  } finally {
    clearTimeout(timeout);
  }
}


// MOBILE_WALLET_CANCELLATION_V1

export async function cancelUnresolvedWalletPayment() {

  if(!API_URL){
    throw new Error('API non configurata');
  }

  const userId = await getWalletPaymentUserId();

  const attempt = await getWalletPaymentAttempt(userId);

  if(!attempt){
    throw new Error('Nessun tentativo da chiudere');
  }

  const token = await AsyncStorage.getItem('token');

  if(!token){
    throw new Error('Sessione scaduta');
  }

  if(await getWalletPaymentUserId() !== userId){
    throw new Error('Sessione cliente modificata');
  }

  const controller = new AbortController();

  const timeout = setTimeout(
    ()=>controller.abort(),
    15000
  );

  try{

    const res = await fetch(
      `${API_URL}/api/booking/payment-attempt/${encodeURIComponent(attempt.key)}/cancel`,
      {
        method:'POST',
        headers:{
          Authorization:`Bearer ${token}`,
          'Cache-Control':'no-cache'
        },
        signal:controller.signal
      }
    );

    const status = await res.json();

    if(!res.ok){
      throw Object.assign(
        new Error(
          status?.error ||
          'Chiusura temporaneamente non disponibile'
        ),
        {
          status:res.status,
          code:status?.code
        }
      );
    }

    if(
      await getWalletPaymentUserId() !== userId ||
      await AsyncStorage.getItem('token') !== token
    ){
      throw new Error('Sessione cliente modificata');
    }

    if(status.idempotencyKey !== attempt.key){
      throw new Error('Riferimento pagamento non verificabile');
    }

    const closed =
      ['annullata','rimborsata','credito_rilasciato'].includes(status.stato) &&
      status.definitivo === true &&
      status.nuovoPagamentoConsentito === true;

    if(!closed){
      return {
        closed:false,
        stato:String(status.stato)
      };
    }

    await clearResolvedWalletPayment(
      userId,
      attempt.key
    );

    return {
      closed:true,
      stato:String(status.stato)
    };

  }finally{
    clearTimeout(timeout);
  }
}

export async function acknowledgeWalletPayment(
  userId: string,
  verifiedKey: string
) {
  if(await getWalletPaymentUserId() !== userId) {
    throw new Error('Sessione cliente modificata');
  }

  await clearResolvedWalletPayment(
    userId,
    verifiedKey
  );
}

// Checkout A/R: funzioni isolate dal checkout singolo.
// Non collegare al pulsante finche' l'accettazione coordinata non e' pronta.

type TrattaARCheckout = "andata" | "ritorno";

export interface ARPaymentLeg {
  ar_tratta: TrattaARCheckout;
  pending_id: number;
  requestId: string;
  prezzo: number;
  clientSecret: string;
}

export interface ARPaymentResponse {
  ar_group_id: string;
  stato: "in_autorizzazione";
  expires_at: string;
  tratte: ARPaymentLeg[];
  confermata: false;
  cattura_abilitata: false;
}

export interface ARVerificationResponse {
  ar_group_id: string;
  stato: string;
  tratte: Array<{ ar_tratta: TrattaARCheckout; autorizzata: boolean }>;
  confermata: false;
  cattura_abilitata: false;
}

function normalizeARCoord(value: any): { lat: number; lon: number } | null {
  const c = value?.coord ?? value?.coordinates ?? value;
  if (!c) return null;
  const rawLat = c.lat ?? c.latitude;
  const rawLon = c.lon ?? c.lng ?? c.longitude;
  if (rawLat == null || rawLon == null || rawLat === "" || rawLon === "") return null;
  const lat = Number(rawLat);
  const lon = Number(rawLon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
      Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
  return { lat, lon };
}

function prepareARLeg(tratta: TrattaARCheckout, slot: any, posti: number) {
  if (!slot) throw new Error(`Seleziona la corsa di ${tratta}.`);
  const tipo = String(slot.tipo ?? slot.tipo_corsa ?? "").toLowerCase().trim();
  if (tipo !== "privata" || slot.is_pool === true) {
    throw new Error("Il checkout A/R supporta attualmente solo due corse private NCC.");
  }
  if (typeof slot.id !== "string" || !slot.id.startsWith("priv_")) {
    throw new Error(`Identificativo della corsa di ${tratta} non valido.`);
  }
  const origine = normalizeARCoord(slot.ricerca_origine ?? slot.origine);
  const destinazione = normalizeARCoord(slot.ricerca_destinazione ?? slot.destinazione);
  if (!origine || !destinazione) {
    throw new Error(`Coordinate della corsa di ${tratta} mancanti: ripeti la ricerca A/R.`);
  }
  const start = new Date(slot.start_datetime);
  if (!Number.isFinite(start.getTime()) || start.getTime() <= Date.now()) {
    throw new Error(`Data di ${tratta} non valida o gia' trascorsa.`);
  }
  if (!Number.isSafeInteger(posti) || posti <= 0) {
    throw new Error("Numero di passeggeri non valido.");
  }
  return {
    ar_tratta: tratta,
    type: "privata" as const,
    slot: { ...slot, origine, destinazione, posti_richiesti: posti },
  };
}

async function arPost<T>(path: string, payload: object): Promise<T> {
  if (!API_URL) throw new Error("EXPO_PUBLIC_API_URL non configurato");
  const token = await AsyncStorage.getItem("token");
  if (!token) throw new Error("Sessione scaduta: effettua nuovamente l'accesso");
  const response = await fetch(`${API_URL}/api/booking${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const raw = await response.text();
  let data: any;
  try { data = JSON.parse(raw); }
  catch { throw new Error("Il backend A/R non ha restituito JSON valido."); }
  if (!response.ok) throw new Error(data?.error ?? data?.message ?? data?.code ?? "Errore checkout A/R");
  return data as T;
}

/** Prepara due autorizzazioni manuali; NON conferma e NON cattura. */
export async function createARPaymentIntents(live = false): Promise<ARPaymentResponse> {
  const state = useBookingStore.getState();
  if (!state.viaggioAR || state.step !== "share") throw new Error("Il riepilogo A/R non e' pronto.");
  const andata = state.risultatiAR.andata.find(item => chiaveCorsaAR(item) === state.selezioniAR.andata);
  const ritorno = state.risultatiAR.ritorno.find(item => chiaveCorsaAR(item) === state.selezioniAR.ritorno);
  if (!andata || !ritorno || !corsaCompatibileAR(andata, ritorno) ||
      !dettagliTrattaValidiAR(andata, state.dettagliAR.andata) ||
      !dettagliTrattaValidiAR(ritorno, state.dettagliAR.ritorno)) {
    throw new Error("Selezioni o dettagli A/R incompleti.");
  }
  const postiAndata = Number(andata?.posti_richiesti);
  const postiRitorno = Number(ritorno?.posti_richiesti);
  if (!Number.isSafeInteger(postiAndata) || postiAndata <= 0 ||
      !Number.isSafeInteger(postiRitorno) || postiRitorno <= 0 ||
      postiAndata !== postiRitorno) {
    throw new Error("Numero di passeggeri A/R non valido o diverso tra andata e ritorno. Ripeti la ricerca.");
  }
  // Le coordinate di ricerca possono essere riutilizzate solo quando presenti e valide.
  // Non utilizzare i punti desiderati PopBus come fermate operative.
  const trattaAndata = prepareARLeg("andata", andata, postiAndata);
  const trattaRitorno = prepareARLeg("ritorno", ritorno, postiRitorno);
  if (new Date(trattaRitorno.slot.start_datetime).getTime() <= new Date(trattaAndata.slot.start_datetime).getTime()) {
    throw new Error("Il ritorno deve essere successivo all'andata.");
  }
  const result = await arPost<ARPaymentResponse>(live ? "/ar/private/payment-intents" : "/ar/private-test/payment-intents", {
    tratte: [trattaAndata, trattaRitorno],
  });
  if (result.stato !== "in_autorizzazione" || result.confermata !== false ||
      result.cattura_abilitata !== false || !result.ar_group_id ||
      !Array.isArray(result.tratte) || result.tratte.length !== 2 ||
      result.tratte[0]?.ar_tratta !== "andata" || result.tratte[1]?.ar_tratta !== "ritorno" ||
      !result.tratte.every(t => typeof t.clientSecret === "string" && !!t.clientSecret)) {
    throw new Error("Risposta del coordinatore A/R non valida.");
  }
  return result;
}

/** Verifica entrambe le autorizzazioni; NON conferma e NON cattura. */
export async function verifyARAuthorization(groupId: string): Promise<ARVerificationResponse> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId)) {
    throw new Error("Identificativo del gruppo A/R non valido.");
  }
  const result = await arPost<ARVerificationResponse>(`/ar/${groupId}/verify-authorization`, {});
  if (result.ar_group_id !== groupId || result.confermata !== false || result.cattura_abilitata !== false) {
    throw new Error("Risposta di verifica A/R non valida.");
  }
  return result;
}

export async function preparePopbusArCheckout(hours: number) {
  const state = useBookingStore.getState();
  if (!state.viaggioAR || state.step !== "share") throw new Error("Apri il riepilogo A/R.");
  const tratte = (["andata", "ritorno"] as const).map(tratta => {
    const slot = state.risultatiAR[tratta].find(item => chiaveCorsaAR(item) === state.selezioniAR[tratta]);
    const details = state.dettagliAR[tratta];
    if (!slot || !String(slot.id).startsWith("virtual_pop_") || !dettagliTrattaValidiAR(slot, details)) {
      throw new Error("Completa i punti di entrambe le tratte PopBus.");
    }
    const origine = normalizeARCoord(slot.ricerca_origine ?? slot.origine);
    const destinazione = normalizeARCoord(slot.ricerca_destinazione ?? slot.destinazione);
    if (!origine || !destinazione) throw new Error("Coordinate di ricerca mancanti. Ripeti la ricerca.");
    const pair = slot.fermate_catalogo_prenotabili === true ? slot.fermate_pixel_popbus : null;
    return {
      ar_tratta: tratta,
      slot: { id: slot.id, origine, destinazione, start_datetime: slot.start_datetime,
        posti_richiesti: Number(slot.posti_richiesti) },
      prezzo_cents: Math.round(Number(slot.prezzo ?? slot.prezzo_totale) * 100),
      scadenza_conferma_ore: hours,
      origineDesiderata: luogoDesideratoValido(details.pickupLocation) ? toDesiredPoint(details.pickupLocation, "salita") : undefined,
      destinazioneDesiderata: luogoDesideratoValido(details.dropoffLocation) ? toDesiredPoint(details.dropoffLocation, "discesa") : undefined,
      livelli_v3: !!slot.livello_popbus, punti_da_confermare: !!pair && slot.punti_da_confermare === true,
      origine_fermata_id: slot.livello_popbus ? undefined : pair?.salita?.fermata_id,
      destinazione_fermata_id: slot.livello_popbus ? undefined : pair?.discesa?.fermata_id,
    };
  });
  return arPost<ARPaymentResponse>("/ar/popbus/payment-intents", { tratte, evento_id: state.eventoAR?.id });
}

export async function cancelPopbusArCheckout(groupId: string) {
  return arPost<{ stato: "annullato" }>(`/ar/${encodeURIComponent(groupId)}/cancel-popbus`, {});
}

export async function cancelPrivateArCheckout(groupId: string) {
  return arPost<{ stato: "annullato" }>(`/ar/${encodeURIComponent(groupId)}/cancel-private`, {});
}
