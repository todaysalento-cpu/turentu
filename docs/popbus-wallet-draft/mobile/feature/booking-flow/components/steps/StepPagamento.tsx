import React, { useMemo, useEffect, useState, useRef } from "react";
import { View, Text, TouchableOpacity, StyleSheet, Alert } from "react-native";
import { ScrollView } from '@/components/bottomsheet/SheetScroll';
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useBookingStore, pixelSelectionValid } from "@/feature/booking-flow/state/booking.store";
import { useBookingPayment } from "../../hooks/useBookingPayment";
import { useWallet } from "@/context/WalletContext";
import { useFormEngine } from "@/feature/search/state/formEngine.store";
import { useNavigationLockStore } from "@/core/overlay/navigation-lock.store";

import { confirmationDeadline, isPopbusPayment, paymentSuccessCopy, POPBUS_DEADLINE_HOURS } from "../../hooks/payment-success-copy";

export default function StepPagamentoCard({
  onSuccess,
  onError,
  onClose,
}: {
  onSuccess?: () => void;
  onError?: (message: string) => void;
  onClose?: () => void;
}) {
  useEffect(() => {
    console.log("🟢 [MOUNT STEP PAGAMENTO] Il componente StepPagamentoCard è stato montato!");
    console.trace("🔍 [TRACCIAMENTO] Stack di mount (guarda chi lo sta chiamando)");
  }, []);

  const { selectedIds, selectedSlotsMap, fermateCatalogoConfermateSlotId } = useBookingStore();
  const { saldo } = useWallet();
  const [usaWallet, setUsaWallet] = useState(false);
  const [deadlineHours, setDeadlineHours] = useState<number>(24);
  const [now, setNow] = useState(Date.now());

  const [isSubmitting, setIsSubmitting] = useState(false);
  const hasStartedPayment = useRef(false);
  const paymentLocked = useNavigationLockStore(
    s => s.owner !== null
  );

  const selectedSlots = useMemo(() => {
    return selectedIds
      .map((id) => selectedSlotsMap[id])
      .filter(Boolean);
  }, [selectedIds, selectedSlotsMap]);

  useEffect(() => {
    console.log("🔍 [DEBUG PAY] SelectedIds:", selectedIds);
    console.log("🔍 [DEBUG PAY] Map Keys:", Object.keys(selectedSlotsMap));
    console.log("🔍 [DEBUG PAY] Resolved Slots Count:", selectedSlots.length);
  }, [selectedIds, selectedSlotsMap, selectedSlots, saldo]);

  const totalPrice = useMemo(() => {
    return selectedSlots.reduce((sum, s) => {
      console.log("🔍 [DEBUG PREZZO] Slot ID:", s.id, "| s.prezzo trovato:", s.prezzo);
      const slotPrice = Number(s.prezzo ?? s.costo ?? s.importo ?? 0);
      return sum + slotPrice;
    }, 0);
  }, [selectedSlots]);

  // La guardia PIXEL verifica i nodi territoriali e le coordinate
  // dei luoghi desiderati; non richiede fermate fisiche in fase di pagamento.
  const pixelReady = pixelSelectionValid(useBookingStore.getState());

  const popbus = selectedSlots.length === 1 && isPopbusPayment(selectedSlots[0]);
  const provisional = popbus && selectedSlots[0]?.punti_da_confermare === true;
  const tettoPopbus = popbus ? Number(selectedSlots[0]?.prezzo_massimo_popbus) : NaN;
  const richiedeTetto = Number.isFinite(tettoPopbus) && tettoPopbus > totalPrice;
  const walletPopbus=popbus&&selectedSlots[0]?.wallet_popbus_eligible===true&&selectedSlots[0]?.livello_popbus==='L2'&&
    selectedSlots[0]?.evento_id==null&&selectedSlots[0]?.fermate_catalogo_prenotabili===true;
  const walletCeiling=walletPopbus&&richiedeTetto?tettoPopbus:totalPrice;
  const currentSaldo = Number(saldo ?? 0);
  const haCreditoSufficente = (walletPopbus||(!provisional&&!richiedeTetto))&&Number.isFinite(currentSaldo)&&currentSaldo>=walletCeiling;



  // MOBILE_WALLET_RECOVERY_UI_V1

  const walletSupported =
    walletPopbus || (selectedSlots.length === 1 &&
    !popbus &&
    !provisional &&
    !richiedeTetto &&
    !(selectedSlots[0] as any)?.is_pool &&
    String(
      (selectedSlots[0] as any)?.tipo ??
      (selectedSlots[0] as any)?.tipo_corsa ??
      ''
    ).toLowerCase() === 'privata');

  const {
    pay,
    loading,
    error,
    paymentReceipt,
    walletUnresolved,
    walletCheckReady,
    checkWalletAttempt,
    verifyWallet,
    closeWalletAttempt,
    acknowledgeReceipt
  } = useBookingPayment(
    usaWallet && walletSupported
  );

  const recoveryRunning = useRef(false);

  useEffect(() => {
    void checkWalletAttempt().catch(() => {
      console.warn('Verifica Wallet non disponibile');
    });
  }, []);

  useEffect(() => {
    if(walletUnresolved) {
      setUsaWallet(true);
    }
  }, [walletUnresolved]);


  // MOBILE_WALLET_CANCELLATION_UI_V1

  const handleWalletCancellation = () => {

    if(
      recoveryRunning.current ||
      loading ||
      isSubmitting ||
      paymentLocked ||
      !walletUnresolved
    ) return;

    Alert.alert(
      'Chiudere il tentativo?',
      'Il tentativo verra chiuso solo se non risulta pagato o se il rimborso e stato verificato. Una prenotazione gia pagata non verra annullata.',
      [
        {
          text:'Indietro',
          style:'cancel'
        },
        {
          text:'Chiudi tentativo',
          onPress:async()=>{

            if(recoveryRunning.current) return;

            if(!useNavigationLockStore.getState().acquire(
              'booking/payment',
              'Chiusura tentativo Wallet'
            )) return;

            recoveryRunning.current=true;
            setIsSubmitting(true);

            try{

              const result = await closeWalletAttempt();

              if(result.closed){

                Alert.alert(
                  result.stato === 'credito_rilasciato' ? 'Credito Wallet liberato' : result.stato === 'rimborsata'
                    ? 'Rimborso verificato'
                    : 'Tentativo chiuso',
                  'Ora puoi effettuare una nuova richiesta.'
                );

                return;
              }

              const messages:Record<string,string> = {
                completata:
                  'Il pagamento risulta effettuato. Usa Verifica pagamento per recuperare la ricevuta.',
                annullamento_in_attesa:'Annullamento richiesto. Il credito verra liberato dopo la chiusura dell’offerta.',
                rilascio_in_attesa:'Credito in attesa di rilascio.',
                credito_riservato:'Credito ancora riservato alla richiesta.',
                credito_acquisito:'Corsa contabilizzata.',
                rimborso_in_attesa:
                  'Il rimborso non risulta ancora completato.',
                in_elaborazione:
                  'Pagamento ancora in elaborazione.',
                da_riconciliare:
                  'Pagamento in verifica amministrativa.'
              };

              Alert.alert(
                'Tentativo protetto',
                messages[result.stato] ||
                'La chiusura non e ancora disponibile.'
              );

            }catch(error:any){

              Alert.alert(
                'Chiusura non confermata',
                error?.message ||
                'Verifica nuovamente lo stato.'
              );

            }finally{

              recoveryRunning.current=false;
              setIsSubmitting(false);

              useNavigationLockStore.getState()
                .release('booking/payment');
            }
          }
        }
      ]
    );
  };

  const handleWalletRecovery = async () => {

    if(
      recoveryRunning.current ||
      loading ||
      isSubmitting ||
      paymentLocked
    ) return;

    if(!useNavigationLockStore.getState().acquire(
      'booking/payment',
      'Verifica pagamento Wallet'
    )) return;

    recoveryRunning.current = true;
    setIsSubmitting(true);

    try {

      if(!walletCheckReady) {
        const exists = await checkWalletAttempt();
        if(!exists) return;
      }

      const success = await verifyWallet();

      if(!success) return;

      const receipt = paymentReceipt.current;

      if(!receipt || receipt.method === 'card') {
        throw new Error('Ricevuta Wallet non disponibile');
      }

      const amount = receipt.amount.toLocaleString(
        'it-IT',
        {style:'currency',currency:'EUR'}
      );

      Alert.alert(
        receipt.method==='wallet_hold'?'Credito Wallet riservato':receipt.method==='wallet_hold_captured'?'Credito Wallet acquisito':'Pagamento Wallet verificato',
        'Importo: '+amount+
        '\n\nLa richiesta originale risulta registrata.',
        [{
          text:'Ho capito',
          onPress:async () => {
            try {
              await acknowledgeReceipt();
              onSuccess?.();
              onClose?.();
            } catch(error:any) {
              Alert.alert(
                'Verifica necessaria',
                error?.message ||
                'Impossibile chiudere il tentativo.'
              );
            }
          }
        }],
        {cancelable:false}
      );

    } catch(error:any) {
      Alert.alert(
        'Verifica pagamento',
        error?.message ||
        'Verifica temporaneamente non disponibile.'
      );

    } finally {
      recoveryRunning.current=false;
      setIsSubmitting(false);
      useNavigationLockStore.getState()
        .release('booking/payment');
    }
  };

  const departure = selectedSlots[0]?.start_datetime;
  const deadline = popbus ? confirmationDeadline(departure, deadlineHours, now) : null;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!popbus || confirmationDeadline(departure, deadlineHours, now)) return;
    const available = [24, 6, 48].find(hours => confirmationDeadline(departure, hours, now));
    if (available != null) setDeadlineHours(available);
  }, [popbus, departure, deadlineHours, now]);

  const handlePay = async () => {

    if(!walletCheckReady || walletUnresolved) {
      await handleWalletRecovery();
      return;
    }

    if(usaWallet && (
      !walletSupported || !haCreditoSufficente
    )) {
      Alert.alert(
        'Pagamento Wallet',
        'Servizio non disponibile o credito insufficiente.'
      );
      return;
    }
    if (hasStartedPayment.current || isSubmitting || loading) {
      console.warn("⚠️ [FRONTEND] Bloccato tentativo di pagamento multiplo!");
      return;
    }

    if (!useNavigationLockStore.getState().acquire(
      "booking/payment",
      "Pagamento in corso"
    )) return;

    let paymentCompleted = false;

    try {
      hasStartedPayment.current = true;
      setIsSubmitting(true);

      console.log("🚀 [DEBUG PAY] Tentativo pagamento - Slots trovati:", selectedSlots.length, "| Usa Wallet:", usaWallet);

      if (!pixelSelectionValid(useBookingStore.getState())) {
        hasStartedPayment.current = false;
        onError?.("Nodi territoriali o luoghi di salita/discesa PIXEL mancanti o non validi");
        return;
      }

      if (selectedSlots.length > 1) {
        hasStartedPayment.current = false;
        onError?.("Pagamento A/R non ancora disponibile: nessuna tratta è stata addebitata.");
        return;
      }

      if (selectedSlots.length === 0) {
        console.error("❌ [DEBUG PAY] Pagamento bloccato: lista slot vuota!");
        hasStartedPayment.current = false;
        onError?.("Nessuno slot selezionato");
        return;
      }

      const rawSlot = selectedSlots.find((s: any) => s.selected === true) || selectedSlots[0];

      if (!rawSlot) {
        hasStartedPayment.current = false;
        onError?.("Nessun slot valido selezionato");
        return;
      }

      if (isPopbusPayment(rawSlot) && !confirmationDeadline(rawSlot.start_datetime, deadlineHours)) {
        hasStartedPayment.current = false;
        onError?.('Il termine di conferma selezionato è trascorso. Scegli una scadenza disponibile o una partenza successiva.');
        setNow(Date.now());
        return;
      }
      const searchForm = useFormEngine.getState().form;
      const origineTesto = searchForm?.localitaOrigine?.description || searchForm?.localitaOrigine?.main;
      const destinazioneTesto = searchForm?.localitaDestinazione?.description || searchForm?.localitaDestinazione?.main;

      const rawId = rawSlot.id || rawSlot.corsa_id;
      const numericId = typeof rawId === 'string' && rawId.includes('_')
        ? Number(rawId.split('_').pop())
        : Number(rawId);

      const cleanId = Number.isNaN(numericId) ? rawId : numericId;

      // ⚠️ FIX CRITICO: Forza il veicolo_id corretto (o usa l'id del veicolo se è una prenotazione privata)
      let veicoloIdPulito = rawSlot.veicolo_id;
      if (!veicoloIdPulito && typeof rawId === 'string' && rawId.startsWith('priv_')) {
        veicoloIdPulito = numericId;
      }

      // 🛠️ Estrazione e normalizzazione sicura degli offset ed indici polyline
      const startOffset = rawSlot.start_offset ?? rawSlot.startOffset ?? 0;
      const endOffset = rawSlot.end_offset ?? rawSlot.endOffset ?? 0;
      const startIndexPolyline = rawSlot.start_index_polyline ?? rawSlot.startIndexPolyline ?? 0;
      const endIndexPolyline = rawSlot.end_index_polyline ?? rawSlot.endIndexPolyline ?? 100;

      const isPopbusVirtuale = String(rawSlot.tipo ?? "").toLowerCase().replace(/[-_\s]/g, "") === "popbus" || String(rawId).startsWith("virtual_pop_");
      if (rawSlot.fermate_catalogo_prenotabili === true && fermateCatalogoConfermateSlotId !== String(rawSlot.id)) {
        hasStartedPayment.current = false;
        onError?.("Conferma le fermate POPBUS prima del pagamento.");
        return;
      }
      const slotSelezionato = {
        ...rawSlot,
        id: rawId,
        corsa_id: isPopbusVirtuale || String(rawId).startsWith("priv_") ? null : (rawSlot.corsa_id ?? cleanId),
        veicolo_id: isPopbusVirtuale ? null : veicoloIdPulito,
        // I nodi territoriali provengono dalla quotazione PIXEL.
        // Le fermate fisiche vengono assegnate successivamente dal worker.
        origine_nodo_territoriale_id: rawSlot.origine_nodo_territoriale_id,
        destinazione_nodo_territoriale_id: rawSlot.destinazione_nodo_territoriale_id,
        origine_fermata_id: !rawSlot.livello_popbus && rawSlot.fermate_catalogo_prenotabili === true ? Number(rawSlot.fermate_pixel_popbus?.salita?.fermata_id) : (isPopbusVirtuale ? null : rawSlot.origine_fermata_id),
        destinazione_fermata_id: !rawSlot.livello_popbus && rawSlot.fermate_catalogo_prenotabili === true ? Number(rawSlot.fermate_pixel_popbus?.discesa?.fermata_id) : (isPopbusVirtuale ? null : rawSlot.destinazione_fermata_id),
        origine_address: origineTesto || rawSlot.origine_address,
        destinazione_address: destinazioneTesto || rawSlot.destinazione_address,
        start_offset: startOffset,
        end_offset: endOffset,
        start_index_polyline: startIndexPolyline,
        end_index_polyline: endIndexPolyline,
      };


      // Il hook useBookingPayment deve preservare questi quattro ID nel payload HTTP.
      const success = await pay([slotSelezionato], { popbusDeadlineHours: deadlineHours });
      if (success) {
        paymentCompleted = true;
        console.log("✅ [DEBUG PAY] Pagamento avvenuto con successo, chiudo i layer");
        const receipt = paymentReceipt.current;
        if (!receipt) throw new Error('Riepilogo del pagamento non disponibile');
        const confirmation = paymentSuccessCopy(slotSelezionato, receipt);
        Alert.alert(confirmation.title, confirmation.message, [{
          text: 'Ho capito',
          onPress: async () => {
            try {
              await acknowledgeReceipt();
            } catch(error:any) {
              hasStartedPayment.current=false;
              setIsSubmitting(false);
              useNavigationLockStore.getState()
                .release("booking/payment");

              Alert.alert(
                'Verifica necessaria',
                error?.message ||
                'Ricevuta da verificare.'
              );
              return;
            }

            useNavigationLockStore.getState()
              .release("booking/payment");
            try {
              onSuccess?.();
            } finally {
              onClose?.();
            }
          },
        }], { cancelable: false });
      } else {
        hasStartedPayment.current = false;
      }
    } catch (err: any) {
      console.error("❌ [DEBUG PAY] Errore caught:", err.message);
      hasStartedPayment.current = paymentCompleted;
      onError?.(err?.message ?? "Errore pagamento");
    } finally {
      if (!paymentCompleted) {
        setTimeout(() => {
          setIsSubmitting(false);
          useNavigationLockStore.getState()
            .release("booking/payment");
        }, 2000);
      }
    }
  };

  return (
    <View style={styles.screen}>
    <ScrollView style={styles.scroll} contentContainerStyle={styles.container} nestedScrollEnabled keyboardShouldPersistTaps="handled">
      <View style={styles.infoBox}>
        <View style={styles.row}>
          <MaterialCommunityIcons name="shield-check" size={24} color="#8CE1AA" />
          <Text style={styles.infoTitle}>Prenotazione sicura</Text>
        </View>
        <View style={styles.infoContent}>
          <Text style={styles.infoText}>• <Text style={styles.bold}>Stato:</Text> {provisional ? "Richiesta in formazione. Prima della conferma verificheremo i punti di incontro." : popbus ? 'Prenotazione registrata; corsa confermata al raggiungimento della soglia e dopo l’accettazione dell’autista.' : 'Richiesta in attesa di accettazione dell’autista.'}</Text>
          <Text style={styles.infoText}>• <Text style={styles.bold}>Pagamento:</Text> {usaWallet && walletPopbus ? 'Il credito viene riservato nel Wallet.' : usaWallet && !provisional && !richiedeTetto ? 'L’importo viene utilizzato dal portafoglio.' : 'L’importo viene preautorizzato sulla carta.'}</Text>
          {usaWallet&&walletPopbus&&<Text style={styles.infoText}>Riservi fino a € {walletCeiling.toFixed(2)}. Addebito del prezzo definitivo a fine corsa; credito residuo liberato. Se la corsa non si conferma, rilascio totale.</Text>}
          {!usaWallet && <Text style={styles.infoText}>• <Text style={styles.bold}>Addebito:</Text> A fine corsa.</Text>}
        </View>
      </View>

      {walletSupported && !walletUnresolved && walletCheckReady && <TouchableOpacity
        style={[
          styles.walletContainer,
          usaWallet && styles.walletContainerActive,
          !haCreditoSufficente && styles.walletContainerDisabled
        ]}
        activeOpacity={haCreditoSufficente ? 0.8 : 1}
        disabled={!haCreditoSufficente || isSubmitting || paymentLocked || loading}
        onPress={() => {
          const nuovoStato = !usaWallet;
          console.log("🔘 [DEBUG BOX] Riga wallet premuta. Nuovo stato desiderato:", nuovoStato);
          setUsaWallet(nuovoStato);
        }}
      >
        <View style={styles.walletInfo}>
          <View style={[styles.iconWrapper, usaWallet && styles.iconWrapperActive]}>
            <MaterialCommunityIcons
              name="wallet"
              size={20}
              color={usaWallet ? "#fff" : haCreditoSufficente ? "#ff3036" : "#94a3b8"}
            />
          </View>
          <View style={styles.walletTextContainer}>
            <Text style={[styles.walletTitle, !haCreditoSufficente && styles.textDisabled]}>
              {walletPopbus?'Riserva credito Wallet':'Usa Credito Portafoglio'}
            </Text>
            <Text style={styles.walletSubtitle}>Disponibile: € {currentSaldo.toFixed(2)}</Text>
          </View>
        </View>

        <View style={[
          styles.customCheckbox,
          usaWallet && styles.customCheckboxChecked,
          !haCreditoSufficente && styles.customCheckboxDisabled
        ]}>
          {usaWallet && (
            <MaterialCommunityIcons name="check" size={14} color="#fff" />
          )}
        </View>
      </TouchableOpacity>}

      {walletSupported && !walletUnresolved && !haCreditoSufficente && (
        <Text style={styles.walletWarning}>
          {totalPrice === 0
            ? "Calcolo importo in corso..."
            : "Credito insufficiente per coprire l'intera corsa."}
        </Text>
      )}

      <View style={styles.summaryContainer}>
        <View>
          <Text style={styles.summaryLabel}>Totale stimato</Text>
          <Text style={styles.summaryCount}>Corsa selezionata</Text>
        </View>
        <Text style={styles.price}>€ {totalPrice.toFixed(2)}</Text>
      </View>

      {popbus && !usaWallet && <Text style={styles.infoText}>L’importo preautorizzato corrisponde al totale mostrato. Riceverai una notifica quando la corsa sarà confermata.</Text>}

      {popbus && <View style={styles.infoBox}>
        <Text style={styles.infoTitle}>Entro quando vuoi la conferma?</Text>
        <Text style={styles.infoText}>Se la corsa non è confermata entro il termine scelto, la richiesta scade.</Text>
        <View style={styles.deadlineOptions}>{POPBUS_DEADLINE_HOURS.map(hours => {
          const available = !!confirmationDeadline(departure, hours, now);
          return <TouchableOpacity key={hours} accessibilityRole="button" accessibilityState={{ selected: deadlineHours === hours, disabled: !available || loading || isSubmitting || paymentLocked }} disabled={!available || loading || isSubmitting || paymentLocked} onPress={() => setDeadlineHours(hours)} style={[styles.deadlineOption, deadlineHours === hours && styles.deadlineSelected, !available && styles.deadlineDisabled]}><Text style={styles.infoText}>{hours} ore prima{!available ? ' · non disponibile' : ''}</Text></TouchableOpacity>;
        })}</View>
        {deadline && POPBUS_DEADLINE_HOURS.some(hours => !confirmationDeadline(departure, hours, now)) && (
          <Text style={styles.infoText}>La partenza è troppo vicina per i termini disabilitati. Puoi scegliere uno dei termini ancora disponibili.</Text>
        )}
        <Text accessibilityLiveRegion="polite" style={deadline ? styles.infoText : styles.error}>{deadline ? 'Conferma entro il ' + deadline.toLocaleString('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'Nessuna scadenza disponibile: scegli una partenza oltre le prossime 6 ore.'}</Text>
      </View>}
      {!pixelReady && <Text style={styles.error}>Nodi territoriali o luoghi di salita/discesa PIXEL non validi.</Text>}
      {selectedSlots.length > 1 && <Text style={styles.error}>Pagamento A/R in preparazione: non è possibile autorizzare una sola tratta.</Text>}
      {error && <Text style={styles.error}>{error}</Text>}


      {(!walletCheckReady || walletUnresolved) && (
        <View style={styles.infoBox}>
          <View style={styles.row}>
            <MaterialCommunityIcons
              name="shield-check"
              size={24}
              color="#ff3036"
            />
            <Text style={styles.infoTitle}>
              {walletUnresolved
                ? 'Pagamento da verificare'
                : 'Verifica sicurezza pagamento'}
            </Text>
          </View>

          <Text style={styles.infoText}>
            {walletUnresolved
              ? 'Verifica la richiesta precedente prima di effettuare un nuovo pagamento. Non cambiare metodo.'
              : 'Controllo dei tentativi di pagamento precedenti.'}
          </Text>
        </View>
      )}


      {walletUnresolved && walletCheckReady && (
        <TouchableOpacity
          accessibilityRole="button"
          onPress={handleWalletCancellation}
          disabled={
            loading ||
            isSubmitting ||
            paymentLocked
          }
          style={[
            styles.cancelBtn,
            {
              marginBottom:12,
              borderWidth:1,
              borderColor:'#3A3A3E'
            },
            (loading || isSubmitting || paymentLocked)
              && {opacity:0.5}
          ]}
        >
          <MaterialCommunityIcons
            name="shield-check"
            size={18}
            color="#B3B3B3"
          />
          <Text style={styles.cancelText}>
            Chiudi tentativo
          </Text>
        </TouchableOpacity>
      )}

    </ScrollView>
    <View style={styles.fixedFooter}>
      <TouchableOpacity
        accessibilityRole="button"
        onPress={handlePay}
        disabled={
          loading ||
          isSubmitting ||
          paymentLocked ||
          (
            walletCheckReady &&
            !walletUnresolved &&
            (
              selectedSlots.length !== 1 ||
              !pixelReady ||
              (popbus && !deadline) ||
              (usaWallet && (
                !walletSupported ||
                !haCreditoSufficente
              ))
            )
          )
        }
        style={[
          styles.button,
          (loading || isSubmitting || paymentLocked)
            && styles.buttonDisabled
        ]}
      >
        <Text style={styles.buttonText}>
          {loading || isSubmitting
            ? 'Elaborazione in corso...'
            : walletUnresolved
              ? 'Verifica pagamento'
              : !walletCheckReady
                ? 'Verifica sicurezza'
                : usaWallet
                  ? walletPopbus?'Riserva € '+walletCeiling.toFixed(2):'Paga con Portafoglio'
                  : popbus ? 'Preautorizza carta' : 'Autorizza pagamento'}
        </Text>
      </TouchableOpacity>
    </View>
    </View>
  );
}

const styles = StyleSheet.create({
  deadlineOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginVertical: 12 },
  deadlineOption: { padding: 12, minHeight: 44, borderRadius: 24, borderWidth: 1, borderColor: '#3A3A3E', backgroundColor: '#262628' },
  deadlineSelected: { borderColor: '#ff3036', backgroundColor: '#352326' },
  deadlineDisabled: { opacity: 0.45 },
  screen: { flex: 1, minHeight: 0, backgroundColor: '#121212' },
  scroll: { flex: 1, minHeight: 0, backgroundColor: '#121212' },
  fixedFooter: { flexShrink: 0, width: '100%', maxWidth: 552, alignSelf: 'center', paddingHorizontal: 12, paddingVertical: 10, borderTopWidth: 1, borderTopColor: '#3A3A3E', backgroundColor: '#121212' },
  container: { width: '100%', maxWidth: 552, alignSelf: 'center', padding: 12, paddingBottom: 24 },
  title: { fontSize: 22, fontWeight: "800", color: "#FFFFFF", marginBottom: 14 },
  infoBox: { backgroundColor: "#262628", padding: 16, borderRadius: 18, marginBottom: 12, borderWidth: 1, borderColor: "#3A3A3E" },
  row: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 10 },
  infoTitle: { fontSize: 16, fontWeight: "800", color: "#FFFFFF" },
  infoContent: { gap: 8 },
  infoText: { fontSize: 14, color: "#B3B3B3", lineHeight: 20 },
  bold: { fontWeight: "700", color: "#FFFFFF" },

  walletContainer: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    backgroundColor: "#262628",
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 18,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: "#3A3A3E"
  },
  walletContainerActive: {
    backgroundColor: "#352326",
    borderColor: "#ff3036",
  },
  walletContainerDisabled: {
    backgroundColor: "#303034",
    borderColor: "#3A3A3E",
    opacity: 0.8
  },
  walletInfo: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 12 },
  iconWrapper: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: "#352326",
    justifyContent: "center",
    alignItems: "center",
  },
  iconWrapperActive: {
    backgroundColor: "#ff3036",
  },
  walletTextContainer: { flex: 1, minWidth: 0, gap: 2 },
  walletTitle: { fontSize: 14, fontWeight: "700", color: "#FFFFFF" },
  walletSubtitle: { fontSize: 12, color: "#B3B3B3" },
  textDisabled: { color: "#94a3b8" },

  customCheckbox: {
    width: 24,
    height: 24,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: "#3A3A3E",
    backgroundColor: "#262628",
    justifyContent: "center",
    alignItems: "center",
  },
  customCheckboxChecked: {
    backgroundColor: "#ff3036",
    borderColor: "#ff3036",
  },
  customCheckboxDisabled: {
    backgroundColor: "#3A3A3E",
    borderColor: "#3A3A3E",
  },

  walletWarning: { fontSize: 11, color: "#ff8e93", marginBottom: 16, marginLeft: 4 },
  summaryContainer: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12, padding: 16, borderWidth: 1, borderRadius: 18, backgroundColor: "#262628", borderColor: "#3A3A3E", marginBottom: 16, marginTop: 10 },
  summaryLabel: { fontSize: 13, color: "#B3B3B3" },
  summaryCount: { fontSize: 14, fontWeight: "600", color: "#FFFFFF" },
  price: { fontSize: 28, fontWeight: "900", color: "#FFFFFF" },
  button: { minHeight: 56, paddingVertical: 14, borderRadius: 28, backgroundColor: "#ff3036", justifyContent: "center", alignItems: "center" },
  buttonDisabled: { backgroundColor: "#3A3A3E" },
  buttonText: { color: "#101018", fontWeight: "800", fontSize: 16 },
  cancelBtn: { marginTop: 10, minHeight: 48, borderRadius: 24, backgroundColor: "#262628", flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4 },
  cancelText: { textAlign: "center", color: "#B3B3B3", fontWeight: "600" },
  error: { color: "#ff8e93", marginBottom: 12, textAlign: "center", fontWeight: "600" },
});

export { styles as bookingPaymentStyles };
