import { useState, useMemo, useRef } from "react";
import { useStripePaymentSheet } from "@/components/stripe/useStripePaymentSheet";
import { useBookingStore } from "../state/booking.store";
import {
  createPaymentIntent,
  recoverWalletPayment,
  cancelUnresolvedWalletPayment,
  acknowledgeWalletPayment
} from "../service/booking.service";

import {
  getWalletPaymentUserId,
  getWalletPaymentAttempt
} from "../service/wallet-payment-guard";
import type { Risultato } from "@/feature/search/types/search.types";
import { useWallet } from "@/context/WalletContext";
import { useFormEngine } from "@/feature/search/state/formEngine.store";

import type { PaymentReceipt } from "./payment-success-copy";

type Coord = { lat: number; lon: number };
type SlotInput = Risultato & Record<string, any>;

function normalizeCoord(value: any): Coord | null {
  if (!value || typeof value !== "object") return null;
  const raw = value.coord ?? value.coordinates ?? value;
  if (!raw || typeof raw !== "object") return null;
  const latValue = raw.lat ?? raw.latitude;
  const lonValue = raw.lon ?? raw.lng ?? raw.longitude;
  if (latValue === undefined || latValue === null || latValue === "" ||
      lonValue === undefined || lonValue === null || lonValue === "") return null;
  const lat = Number(latValue);
  const lon = Number(lonValue);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
      lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  // (0,0) e' il placeholder utilizzato dagli slot virtuali, non una localita' di ricerca.
  if (lat === 0 && lon === 0) return null;
  return { lat, lon };
}

function extractCoords(slot: SlotInput) {
  return {
    origine: slot.origine ?? slot.coordOrigine ?? slot.coord_origine ?? slot.start_coord,
    destinazione: slot.destinazione ?? slot.coordDestinazione ?? slot.coordDest ?? slot.coord_dest ?? slot.end_coord,
  };
}

function extractStartDate(slot: SlotInput): string {
  const raw = slot.start_datetime ?? slot.oraPartenza ?? slot.startDate;
  if (!raw) throw new Error(`Data di partenza mancante per lo slot ${slot.id}`);
  const date = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
    throw new Error(`Data di partenza non valida o non futura per lo slot ${slot.id}`);
  }
  return date.toISOString();
}

function extractSeats(slot: SlotInput): number {
  const seats = Number(slot.posti_richiesti ?? slot.postiRichiesti);
  if (!Number.isInteger(seats) || seats <= 0) {
    throw new Error(`Numero passeggeri mancante o non valido per lo slot ${slot.id}`);
  }
  return seats;
}

function cleanAddress(value: any): string {
  if (!value) return "";
  if (typeof value === "string") {
    if (value.trim().startsWith("{")) {
      try { return cleanAddress(JSON.parse(value)); } catch { return value; }
    }
    return value;
  }
  return String(value.description ?? value.main ?? value.name ?? "");
}

function cleanId(value: any): any {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string" && value.startsWith("virtual_")) return value;
  if (typeof value === "string" && value.includes("_")) {
    const suffix = value.split("_").pop();
    if (suffix && /^\d+$/.test(suffix)) return Number(suffix);
    return value;
  }
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : value;
}

export function useBookingPayment(usaWallet: boolean = false) {
  const { initPaymentSheet, presentPaymentSheet } = useStripePaymentSheet();
  const { selectedIds, selectedSlotsMap } = useBookingStore();
  const { refreshSaldo } = useWallet();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isPayRunning = useRef(false);
  const paymentReceipt = useRef<PaymentReceipt | null>(null);

  // MOBILE_WALLET_RECOVERY_HOOK_V1

  const [walletUnresolved,setWalletUnresolved] =
    useState(false);

  const [walletCheckReady,setWalletCheckReady] =
    useState(false);

  const checkWalletAttempt = async (): Promise<boolean> => {
    try {
      const userId = await getWalletPaymentUserId();
      const attempt = await getWalletPaymentAttempt(userId);

      setWalletUnresolved(Boolean(attempt));
      setWalletCheckReady(true);

      return Boolean(attempt);
    } catch(error) {
      setWalletCheckReady(false);
      throw error;
    }
  };

  const acceptWalletResponse = async (data:any) => {

    const amount = data?.creditoAcquisito===true?data?.importoAddebitato:data?.importoAutorizzato;
    const verification = data?.walletVerification;

    if(
      !((data?.pagatoConWallet===true&&data?.creditoRiservato!==true&&data?.creditoAcquisito!==true) ||
        (data?.pagatoConWallet===false&&((data?.creditoRiservato===true)!==(data?.creditoAcquisito===true)))) ||
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      !verification?.userId ||
      !verification?.key
    ) {
      throw new Error('Esito Wallet da verificare.');
    }

    paymentReceipt.current = {
      method:data.creditoRiservato===true?'wallet_hold':data.creditoAcquisito===true?'wallet_hold_captured':'wallet',
      amount,
      pendingStatus:data.pending?.[0]?.stato,
      confirmationDeadline:data.pending?.[0]?.conferma_entro,
      walletVerification:verification
    };

    setWalletUnresolved(true);

    try {
      await refreshSaldo();
    } catch(error) {
      console.warn('Saldo non aggiornato');
    }

    return true;
  };

  const verifyWallet = async (): Promise<boolean> => {

    if(isPayRunning.current) return false;

    isPayRunning.current=true;
    paymentReceipt.current=null;
    setLoading(true);
    setError(null);

    try {
      const result = await recoverWalletPayment();

      return await acceptWalletResponse(result.data);

    } catch(error:any) {

      setError(
        error?.message ||
        'Impossibile verificare il pagamento.'
      );

      try {
        await checkWalletAttempt();
      } catch {
        setWalletCheckReady(false);
      }

      return false;

    } finally {
      setLoading(false);
      isPayRunning.current=false;
    }
  };


  // MOBILE_WALLET_CANCELLATION_HOOK_V1

  const closeWalletAttempt = async () => {

    if(isPayRunning.current){
      throw new Error('Operazione gia in corso');
    }

    isPayRunning.current = true;

    try{

      const result =
        await cancelUnresolvedWalletPayment();

      return result;

    }finally{

      try{
        await checkWalletAttempt();
      }finally{
        isPayRunning.current = false;
      }
    }
  };

  const acknowledgeReceipt = async (): Promise<void> => {

    const current = paymentReceipt.current;

    if(!current) {
      throw new Error('Ricevuta non disponibile');
    }

    if(current.method === 'card') return;

    const verified = current.walletVerification;

    if(!verified) {
      throw new Error('Riferimento Wallet non disponibile');
    }

    await acknowledgeWalletPayment(
      verified.userId,
      verified.key
    );

    await checkWalletAttempt();
  };

  const selectedSlots: Risultato[] = useMemo(() => {
    const uniqueIds = Array.from(new Set(selectedIds));
    const slots = uniqueIds.map((id) => selectedSlotsMap[id]).filter((r): r is Risultato => Boolean(r));
    console.log(`🔍 [DEBUG PAY] Slot selezionati deduplicati: ${slots.length}`, uniqueIds);
    return slots;
  }, [selectedIds, selectedSlotsMap]);

  const type = useMemo(() => {
    return selectedSlots.some((s: any) => !String(s.tipo ?? s.tipo_corsa ?? "").toLowerCase().replace(/[-_\s]/g, "").includes("popbus") && (s.tipo === "condivisa" || s.is_pool))
      ? "condivisa" : "privata";
  }, [selectedSlots]);

  // Accetta gli slot preparati dal componente; senza argomento usa lo store.
  const pay = async (slotsOverride?: SlotInput[], options?: { popbusDeadlineHours?: number }): Promise<boolean> => {
    if (isPayRunning.current) {
      console.warn("⚠️ [PAYMENT LOCK] Tentativo multiplo bloccato");
      return false;
    }
    isPayRunning.current = true;
    paymentReceipt.current = null;
    setLoading(true);
    setError(null);

    try {

      if(await checkWalletAttempt()) {
        throw new Error(
          'Verifica il pagamento Wallet precedente prima di proseguire.'
        );
      }

      const inputSlots = (slotsOverride?.length ? slotsOverride : selectedSlots) as SlotInput[];
      if (!inputSlots.length) throw new Error("Nessuno slot selezionato");
      // Fail-closed: il backend accetta una sola tratta. Mai addebitare un A/R parziale.
      if (inputSlots.length !== 1) {
        throw new Error("Pagamento A/R non ancora disponibile: entrambe le tratte devono essere autorizzate insieme.");
      }

      const searchForm = useFormEngine.getState().form;
      const formOrigine = normalizeCoord(searchForm?.localitaOrigine);
      const formDestinazione = normalizeCoord(searchForm?.localitaDestinazione);
      const origineTesto = cleanAddress(searchForm?.localitaOrigine);
      const destinazioneTesto = cleanAddress(searchForm?.localitaDestinazione);

      const normalized = inputSlots.map((slot) => {
        const raw = extractCoords(slot);
        const isPool = Boolean(slot.is_pool);
        // Gli slot POPBUS virtuali hanno spesso coordinate (0,0).
        // Per POPBUS si usano le coordinate della ricerca, se disponibili.
        const popbus = String(slot.tipo ?? slot.tipo_corsa ?? "").toLowerCase().replace(/[-_\s]/g, "") === "popbus";
        const origine = popbus && normalizeCoord(slot.ricerca_origine) || (isPool || popbus ? (formOrigine ?? normalizeCoord(raw.origine)) : (normalizeCoord(raw.origine) ?? formOrigine));
        const destinazione = popbus && normalizeCoord(slot.ricerca_destinazione) || (isPool || popbus ? (formDestinazione ?? normalizeCoord(raw.destinazione)) : (normalizeCoord(raw.destinazione) ?? formDestinazione));
        if (!origine || !destinazione) {
          throw new Error(`Coordinate origine/destinazione non valide per lo slot ${slot.id}`);
        }
        const start_datetime = extractStartDate(slot);
        const posti_richiesti = extractSeats(slot);
        const prezzo = Number(slot.prezzo ?? slot.costo ?? slot.importo);
        if (!Number.isFinite(prezzo) || prezzo <= 0) {
          throw new Error(`Prezzo non valido per lo slot ${slot.id}`);
        }
        return { slot, origine, destinazione, start_datetime, posti_richiesti, prezzo };
      });

      const totalPrice = normalized.reduce((sum, item) => sum + item.prezzo, 0);
      if (!Number.isFinite(totalPrice) || totalPrice <= 0) throw new Error("Prezzo totale non valido");
      console.log(`💰 [DEBUG PAY] Prezzo totale calcolato: ${totalPrice}€`);

      const target = normalized[0];
      const slot = target.slot;
      const isPool = Boolean(slot.is_pool);
      const paymentType: 'condivisa' | 'privata' = inputSlots.some((s) => !String(s.tipo ?? s.tipo_corsa ?? "").toLowerCase().replace(/[-_\s]/g, "").includes("popbus") && (s.tipo === "condivisa" || s.is_pool))
        ? "condivisa" : "privata";
      const rawId = slot.id ?? slot.corsa_id;
      const sanitizedId = rawId;
      const veicoloId = slot.veicolo_id ?? slot.vehicle_id ?? slot.veicoloId ?? null;
      const popbus =
        String(slot.tipo ?? slot.tipo_corsa ?? "")
          .toLowerCase()
          .replace(/[-_\s]/g, "") === "popbus" ||
        String(slot.id ?? "").startsWith("virtual_pop_");

      const positiveId = (v: unknown): number | null =>
        Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;

      // In fase di pagamento PIXEL richiede i nodi territoriali.
      // Le fermate fisiche vengono selezionate e persistite successivamente dal worker.
      const pixelIds: Record<string, number | null> = popbus ? {
        origine_nodo_territoriale_id:
          positiveId(slot.origine_nodo_territoriale_id),
        destinazione_nodo_territoriale_id:
          positiveId(slot.destinazione_nodo_territoriale_id),
        origine_fermata_id: !(slot as any).livello_popbus && slot.fermate_catalogo_prenotabili === true ?
          positiveId(slot.fermate_pixel_popbus?.salita?.fermata_id) : null,
        destinazione_fermata_id: !(slot as any).livello_popbus && slot.fermate_catalogo_prenotabili === true ?
          positiveId(slot.fermate_pixel_popbus?.discesa?.fermata_id) : null,
      } : {};

      if (popbus) {
        console.log("[PIXEL_PAYMENT_DIAG]", JSON.stringify({
          pixelIds,
          fermateAssegnate: Boolean(pixelIds.origine_fermata_id && pixelIds.destinazione_fermata_id),
          pixelStato: slot.pixel_stato ?? null,
        }));
      }

      if (popbus && (
        !pixelIds.origine_nodo_territoriale_id ||
        !pixelIds.destinazione_nodo_territoriale_id ||
        pixelIds.origine_nodo_territoriale_id ===
          pixelIds.destinazione_nodo_territoriale_id
      )) {
        throw new Error("Nodi territoriali PIXEL non validi per il pagamento");
      }

      if (popbus && !(slot as any).livello_popbus && slot.fermate_catalogo_prenotabili === true &&
          (!pixelIds.origine_fermata_id || !pixelIds.destinazione_fermata_id ||
           pixelIds.origine_fermata_id === pixelIds.destinazione_fermata_id)) {
        throw new Error('Coppia di fermate catalogo incompleta: ripeti la ricerca.');
      }

      const payload = {
        type: paymentType,
        ...(popbus && !(slot as any).livello_popbus && slot.fermate_catalogo_prenotabili === true ? {
          origine_fermata_id: pixelIds.origine_fermata_id,
          destinazione_fermata_id: pixelIds.destinazione_fermata_id,
        } : {}),
        prezzo: totalPrice,
        usaWallet,
        ...(popbus ? {
          scadenza_conferma_ore: options?.popbusDeadlineHours ?? 24,
          prezzo_massimo_popbus: slot.prezzo_massimo_popbus,
          ...(usaWallet?{wallet_popbus_max:Number(slot.prezzo_massimo_popbus??totalPrice)}:{}),
        } : {}),
        searchOrigine: popbus ? target.origine : formOrigine ?? target.origine,
        searchDestinazione: popbus ? target.destinazione : formDestinazione ?? target.destinazione,
        slots: [{
          id: sanitizedId,
          ...pixelIds,
          fermate_catalogo_prenotabili: slot.fermate_catalogo_prenotabili === true,
          fermate_pixel_popbus: slot.fermate_pixel_popbus,
          corsa_id: isPool || String(rawId).startsWith("priv_") ? null : (slot.corsa_id != null ? cleanId(slot.corsa_id) : cleanId(rawId)),
          tratta_id: slot.tratta_id ?? null,
          veicolo_id: veicoloId,
          is_pool: isPool,
          start_datetime: target.start_datetime,
          posti_richiesti: target.posti_richiesti,
          classe: slot.classe ?? "STANDARD",
          badge: slot.badge,
          origine: target.origine,
          destinazione: target.destinazione,
          origine_address: cleanAddress(slot.origine_address) || origineTesto,
          destinazione_address: cleanAddress(slot.destinazione_address) || destinazioneTesto,
          durata_minuti: Number(slot.durata_minuti ?? slot.durataMinuti ?? slot.durata ?? 30),
          distanza: Number(slot.distanza ?? slot.distanzaKm ?? 0),
          start_offset: Number(slot.start_offset ?? slot.startOffset ?? 0),
          end_offset: Number(slot.end_offset ?? slot.endOffset ?? slot.distanza ?? 0),
          start_index_polyline: Number(slot.start_index_polyline ?? slot.startIndexPolyline ?? 0),
          end_index_polyline: Number(slot.end_index_polyline ?? slot.endIndexPolyline ?? 100),
        }],
      };

      console.log("🚗 [DEBUG PAY] veicolo_id:", veicoloId);
      const data = await createPaymentIntent(payload);



      if (data.pagatoConWallet || data.creditoRiservato === true) {
        return await acceptWalletResponse(data);
      }

      if(usaWallet) throw new Error('Risposta Wallet non verificata. Nessun pagamento su carta avviato.');
      if (!data.clientSecret) throw new Error("Client secret mancante dalla risposta del server");

      if (popbus && (typeof data.importoAutorizzato !== "number" ||
          Math.round(data.importoAutorizzato * 100) !== Math.round((usaWallet?Number(slot.prezzo_massimo_popbus??totalPrice):totalPrice) * 100))) {
        throw new Error("L’importo della preautorizzazione è cambiato. Non hai autorizzato alcun pagamento. Ripeti la ricerca.");
      }

      const { error: initError } = await initPaymentSheet({
        paymentIntentClientSecret: data.clientSecret,
        merchantDisplayName: "Turentu",
      });
      if (initError) throw initError;

      const { error: payError } = await presentPaymentSheet();
      if (payError) throw payError;

      paymentReceipt.current = { method: 'card', amount: data.importoAutorizzato ?? totalPrice, confirmationDeadline: data.pending?.[0]?.conferma_entro };
      console.log("✅ [DEBUG PAY] Autorizzazione Stripe completata");
      return true;
    } catch (err: any) {
      console.error("❌ PAYMENT ERROR:", err);
      setError(err?.message || "Errore durante il pagamento");

      try {
        await checkWalletAttempt();
      } catch {
        setWalletCheckReady(false);
      }
      return false;
    } finally {
      setLoading(false);
      isPayRunning.current = false;
      console.log("🏁 [DEBUG PAY] Processo di pagamento terminato.");
    }
  };

  return {
    pay,
    loading,
    error,
    selectedSlots,
    type,
    paymentReceipt,
    walletUnresolved,
    walletCheckReady,
    checkWalletAttempt,
    verifyWallet,
    closeWalletAttempt,
    acknowledgeReceipt
  };
}
