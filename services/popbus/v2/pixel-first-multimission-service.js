import { lockCommercialVehicle, getCommercialVehicleIds } from '../../production-guard/production-guard.repository.js';
import { ricaviPopbusPerRiempimento } from '../../../utils/maggiorazione-riempimento.js';
// TURENTU ÔÇö PIXEL-first, coppie multimissione: integrazione transazionale controllata.
// PIXEL e' l'unico produttore di direttrici. Nessuna scrittura fuori da BEGIN.
// ROLLBACK_ONLY (default) / LIVE (opt-in esplicito, NON collaudato su DB reale).
import { leg } from './planner.js';
import { leggiLimiteOpportunita } from './popbus-worker-limits.js';
import { generaFormazioniAlternative, valutaRichieste, verificaQualitaRichieste } from './model.js';
import { leggiContestiOpportunitaPixel } from './pixel-opportunity-adapter.js';
import { leggiRegistroAr } from './pixel-ar-registry.js';
import { generaFormazioniArSafe } from './pixel-ar-safe-formations.js';
import { generaFormazioniPerQuantita, indicizzaGruppiEquivalenti, riassegnaRichiesteEquivalenti } from './popbus-request-groups.js';
import { DEFAULT_RADIUS_METERS, DEFAULT_LIMIT } from './popbus-stop-candidates.service.js';
import { creaRicercaFermateSnapshot } from './popbus-stop-snapshot.service.js';
import { generaCicliDueMissioniShadow } from './pixel-multimission-shadow.js';
import { componiCicloInCorsa } from './popbus-single-corsa-assembler.js';
import { preparaCicloPixelPerPersistenza } from './popbus-p0-c8-adapter.js';
import { registraMissioniAttivazione } from './popbus-cycle-persistence.js';
import { verificaTurnoVeicolo } from './popbus-vehicle-availability.js';
import { valutaEconomiaCiclo } from './cycle-pricing.js';
import { fingerprintRichiesta } from './request-fingerprint.js';
import polyline from 'polyline';
import { verificaPagamento } from './acceptance.js';
import { assertPixelRoutingBudget } from '../../../utils/pixel-routing-budget.js';
import { assertCanaryCycle, validateCanaryScope } from './popbus-canary-scope.js';
import { preparaAlternativeFisicheFormazione } from './popbus-pixel-physical-candidates.service.js';
import { preparaCandidatiFisiciMultimissione } from './popbus-physical-multimission-candidates.js';
import { selezionaCicliFisiciShadow } from './popbus-physical-cycle-selector.js';
import { diagnosticaFinestreCandidatiFisiciShadow } from './popbus-physical-candidates-time-shadow.js';
import { diagnosticaCoppieFisicheTemporaliShadow } from './popbus-physical-pairs-time-shadow.js';
import { operationalMode, liveScopeEnabled } from '../../payments/wallet-extended-mode.service.js';
import { walletOperationalTestEnabled } from '../../payments/wallet-extended-operational.service.js';
import {walletArCycleEligible,selectWalletArPhysicalBundle} from './wallet-ar-physical-bundle-selector.js';
import {persistiBundleFisicoWalletARInTransazioneV2} from './popbus-physical-writer-v2.js';
import { verificaCicloFisicoTransazionale, collaudaPersistenzaCicloFisicoV2, persistiCicloFisicoPerCollaudoInTransazioneV2, persistiCicloFisicoLiveInTransazioneV2 } from './popbus-physical-writer-v2.js';
import {
  caricaImpegniVeicoliShadow,
  verificaConflittoInMemoria
} from './vehicle-commitments-shadow.js';

const fail = m => { throw new Error('PIXEL_FIRST_MULTI: ' + m); };
const positive = x => Number.isSafeInteger(Number(x)) && Number(x) > 0;
const numeric = x => x !== null && x !== undefined && Number.isFinite(Number(x));
const millis = x => new Date(x).getTime();
const expectedMs = 30 * 60000;
const limits = Object.freeze({ opportunita: leggiLimiteOpportunita(), formazioni: 120, veicoli: 35, coppie: 1200, routing: 220 });
// Ordinamento globale esatto di blocchi gia' ordinati. Nessun TOP-K.
// Il limite coppie e' ora la dimensione del blocco, non il massimo totale.
function confrontaCoppie(x,y) {
  return y.upperMargin-x.upperMargin ||
    Number(x.v.id)-Number(y.v.id) || x.a.departure-y.a.departure ||
    Number(x.a.pixelOpportunitaId)-Number(y.a.pixelOpportunitaId) ||
    Number(x.b.pixelOpportunitaId)-Number(y.b.pixelOpportunitaId);
}
function* unisciBlocchiOrdinati(blocchi) {
  const heap=[];
  const precede=(a,b)=>confrontaCoppie(a.p,b.p)<0 ||
    (confrontaCoppie(a.p,b.p)===0 && (a.blocco<b.blocco ||
      (a.blocco===b.blocco && a.indice<b.indice)));
  function push(item) {
    heap.push(item);
    let i=heap.length-1;
    while(i>0) {
      const parent=(i-1)>>1;
      if(!precede(heap[i],heap[parent])) break;
      [heap[i],heap[parent]]=[heap[parent],heap[i]];i=parent;
    }
  }
  function pop() {
    const top=heap[0],last=heap.pop();
    if(heap.length) {
      heap[0]=last;let i=0;
      while(true) {
        const left=i*2+1,right=left+1;
        let best=i;
        if(left<heap.length && precede(heap[left],heap[best])) best=left;
        if(right<heap.length && precede(heap[right],heap[best])) best=right;
        if(best===i) break;
        [heap[i],heap[best]]=[heap[best],heap[i]];i=best;
      }
    }
    return top;
  }
  for(let i=0;i<blocchi.length;i++) if(blocchi[i].length)
    push({p:blocchi[i][0],blocco:i,indice:0});
  while(heap.length) {
    const item=pop();yield item.p;
    const next=item.indice+1;
    if(next<blocchi[item.blocco].length)
      push({p:blocchi[item.blocco][next],blocco:item.blocco,indice:next});
  }
}
const radians = x => Number(x) * Math.PI / 180;
function metresBetween(a, b) {
  const x = radians(Number(b[0]) - Number(a[0]));
  const y = radians(Number(b[1]) - Number(a[1]));
  const lat = radians((Number(a[0]) + Number(b[0])) / 2);
  return 6371008.8 * Math.hypot(x, y * Math.cos(lat));
}
function checkLeg(leg, from, to, label) {
  if (!numeric(leg?.metres) || !numeric(leg?.seconds) || Number(leg.metres) < 0 ||
      Number(leg.seconds) < 0 || !leg.polyline) fail(label + ': routing incompleto');
  const pts = polyline.decode(leg.polyline);
  if (pts.length < 2 || pts.some(p => !numeric(p[0]) || !numeric(p[1]))) fail(label + ': polilinea malformata');
  // Centri nodo e accessi stradali non sempre coincidono: tolleranza max 250 m.
  if (metresBetween(pts[0], [from.lat, from.lon]) > 250 ||
      metresBetween(pts.at(-1), [to.lat, to.lon]) > 250) {
    fail(label + ': polilinea non ancorata ai nodi');
  }
  return pts;
}
function checkPlanGeometry(plan) {
  let previousEnd = null;
  for (let i = 0; i < plan.legs.length; i++) {
    const pts=checkLeg(plan.legs[i], plan.coordinates[i], plan.coordinates[i+1], `leg ${i}`);
    // Non basta che ogni segmento abbia una polilinea: deve essere continuo
    // anche il raccordo tra missioni, trasferimento e attesa.
    if (previousEnd && metresBetween(previousEnd,pts[0])>75)
      fail(`geometria disconnessa fra i segmenti ${i-1}/${i}`);
    previousEnd=pts.at(-1);
  }
}
function samePoint(a,b) { return Math.abs(Number(a.lat)-Number(b.lat)) < 1e-7 && Math.abs(Number(a.lon)-Number(b.lon)) < 1e-7; }
function zeroLeg(point) {
  // Polilinea di due punti coincidenti, per geometria e acceptance.
  const lat = Math.round(Number(point.lat)*1e5)/1e5;
  const lon = Math.round(Number(point.lon)*1e5)/1e5;
  return {metres:0,seconds:0,polyline:polyline.encode([[lat,lon],[lat,lon]]),roadCoincident:true};
}
async function movement(a,b) { return samePoint(a,b) ? zeroLeg(a) : leg(a,b); }
function arComplete(ids, registro) {
  const s = new Set(ids.map(Number));
  const bad = new Set(registro.esclusiIds.map(Number));
  if (ids.some(id => bad.has(Number(id)))) return false;
  return registro.arPairs.every(p => s.has(Number(p.andata)) === s.has(Number(p.ritorno)));
}
async function conflicts(client, vehicleId, start, end) {
  const {rows} = await client.query(`
    SELECT 1 AS found FROM popbus_attivazioni a
    WHERE a.veicolo_id=$1 AND a.stato IN ('in_attesa_autista','confermata')
      AND COALESCE((a.piano->>'busyStart')::timestamptz,a.partenza) < $3
      AND COALESCE((a.piano->>'busyEnd')::timestamptz,a.arrivo) > $2
    UNION ALL
    SELECT 1 FROM corse c WHERE c.veicolo_id=$1 AND c.stato IN ('prenotabile','in_corso','da_attivare')
      AND c.start_datetime < $3 AND (c.arrivo_datetime IS NULL OR c.arrivo_datetime > $2)
`, [vehicleId,new Date(start),new Date(end)]);
  return rows.length > 0;
}
async function candidates(client, now, opportunityIds = null, historicalPhysicalShadow = false,
  canary = null, raggruppaFermate = false) {
  const contexts = await leggiContestiOpportunitaPixel({
    client,
    limit: limits.opportunita + 1,
    opportunityIds,
    historicalPhysicalShadow
  });
  if (contexts.length > limits.opportunita) fail('limite opportunita raggiunto: niente troncamento');
  if (!contexts.length) return {contexts,missioni:[],vehicles:[],nodi:[],registro:null};
  const ids = [...new Set(contexts.flatMap(c=>c.richiesta_ids.map(Number)))];
  const registro = await leggiRegistroAr({client,richiestaIds:ids});
  const nodeIds = [...new Set(contexts.flatMap(c=>c.plan.nodes.map(Number)))];
  const {rows:nodi} = await client.query(`SELECT id,nome AS nome_nodo,
    ST_Y(posizione::geometry) AS lat,ST_X(posizione::geometry) AS lon
    FROM nodi_territoriali WHERE id=ANY($1::bigint[]) AND attivo=TRUE`,[nodeIds]);
  if (nodi.length !== nodeIds.length) fail('nodo PIXEL mancante/inattivo');
  const byNode = new Map(nodi.map(n=>[Number(n.id),n]));
  const commercialIds = await getCommercialVehicleIds(client);
  const {rows:allVehicles} = await client.query(`SELECT v.id,v.driver_id,v.posti_totali,v.maggiorazione_riempimento_percentuale,t.euro_km,
    to_jsonb(v)->>'tipo' AS tipo_veicolo,
    dv.start,dv.fine,dv.giorni_esclusi,dv.inattivita,
    ST_Y(COALESCE(dv.coord,v.coord)::geometry) AS lat,
    ST_X(COALESCE(dv.coord,v.coord)::geometry) AS lon
    FROM veicolo v JOIN disponibilita_veicolo dv ON dv.veicolo_id=v.id
    JOIN LATERAL(SELECT MIN(euro_km) AS euro_km FROM tariffe
      WHERE veicolo_id=v.id AND tipo='standard' AND euro_km>0) t ON t.euro_km IS NOT NULL
    WHERE v.stato IS DISTINCT FROM 'eliminato' AND v.driver_id > 0 AND v.posti_totali>0
      AND COALESCE(dv.coord,v.coord) IS NOT NULL${canary ? ' AND v.id=$1 AND v.driver_id=$2' : ''} ORDER BY v.id`,
    canary ? [canary.vehicleId, canary.operatorId] : []);
  const vehicles = allVehicles.filter(v => commercialIds.has(Number(v.id)));
  // Una configurazione del turno per ogni veicolo resta una scelta diversa
  // per l'ottimizzazione: capienza/margine sono ricalcolati in transazione.
  if (vehicles.length > limits.veicoli) fail('limite veicoli raggiunto: niente troncamento');
  let ricercaFermate;
  let gruppiRichieste = new Map();
  let fermatePerRichiesta;
  if (raggruppaFermate && vehicles.length && contexts.some(c => c.requests.length > 1)) {
    ricercaFermate = creaRicercaFermateSnapshot({client, richiestaIds:ids});
    const fermate = await ricercaFermate.cerca({
      client, richiestaIds:ids, raggioMetri:DEFAULT_RADIUS_METERS, limite:DEFAULT_LIMIT
    });
    gruppiRichieste = indicizzaGruppiEquivalenti(contexts, fermate, registro,
      vehicles.some(v => Number(v.maggiorazione_riempimento_percentuale) > 0));
    fermatePerRichiesta = new Map(fermate.map(f => [Number(f.richiesta_id), f]));
  }
  const diagnosticaRaggruppamento = [];
  const missioni=[];
  for (const ctx of contexts) {
    // La finestra PIXEL vincola la partenza gia' durante la formazione.
    // Gli adapter locali coprono anche i fallback A/R senza modificare il generatore puro.
    const departureWindow = {start:ctx.window.start,end:ctx.window.end};
    const valutaNellaFinestraPixel = (plan,requests,seeds,options={}) =>
      valutaRichieste(plan,requests,seeds,{...options,departureWindow});
    const generaNellaFinestraPixel = (plan,requests,seeds,options={}) =>
      generaFormazioniAlternative(plan,requests,seeds,{...options,departureWindow});
    const raggruppata = ctx.richiesta_ids.some(id => gruppiRichieste.has(Number(id)));
    const {formazioni,diagnostica} = raggruppata
      ? generaFormazioniPerQuantita({plan:ctx.plan, requests:ctx.requests,
        gruppi:gruppiRichieste, departureWindow, maxFormazioni:limits.formazioni})
      : generaFormazioniArSafe({plan:ctx.plan,requests:ctx.requests,
      seeds:ctx.richiesta_ids,registro,
      generaFormazioniAlternative:generaNellaFinestraPixel,
      valutaRichieste:valutaNellaFinestraPixel,
      maxSeeds:100,maxFormazioni:limits.formazioni});
    if (raggruppata) diagnosticaRaggruppamento.push({
      opportunitaId:ctx.pixel_opportunita_id, ...diagnostica
    });
    if (process.env.POPBUS_PIXEL_DIAGNOSTICA === '1') {
      console.log('[PIXEL FORMAZIONI]', {
        opportunitaId: ctx.pixel_opportunita_id,
        richiesteContesto: ctx.requests.length,
        seed: ctx.richiesta_ids,
        formazioniGenerate: formazioni.length,
        diagnostica
      });
    }
    const debugFiltri = process.env.POPBUS_PIXEL_DIAGNOSTICA === '1';
    const scarti = {
      partenzaNonNumerica: 0, arrivoNonNumerico: 0,
      partenzaNonFutura: 0, partenzaPrimaFinestra: 0,
      partenzaDopoFinestra: 0, arrivoNonSuccessivo: 0,
      richiesteNonCorrispondenti: 0, qualitaNonValida: 0,
      statoNonInAttesa: 0, corsaGiaAssociata: 0,
      clienteNonValido: 0, postiNonValidi: 0,
      prezzoNonValido: 0, paymentIntentMancante: 0,
      dataRichiestaNonValida: 0, ammesse: 0
    };
    for (const evaluation of formazioni) {
      // Stessa priorita' dei filtri originali: una formazione e' conteggiata
      // una sola volta, nella prima condizione che ne impedisce l'ammissione.
      const temporalReason = !numeric(evaluation.departure) ? 'partenzaNonNumerica'
        : !numeric(evaluation.arrival) ? 'arrivoNonNumerico'
        : evaluation.departure <= now ? 'partenzaNonFutura'
        : evaluation.departure < ctx.window.start ? 'partenzaPrimaFinestra'
        : evaluation.departure > ctx.window.end ? 'partenzaDopoFinestra'
        : evaluation.arrival <= evaluation.departure ? 'arrivoNonSuccessivo'
        : null;
      if (temporalReason) { scarti[temporalReason]++; continue; }
      const selected = ctx.requests.filter(r=>evaluation.requests.some(x=>Number(x.id)===Number(r.id)));
      if (selected.length !== evaluation.requests.length) {
        scarti.richiesteNonCorrispondenti++; continue;
      }
      if (!verificaQualitaRichieste(ctx.plan,selected).ok) {
        scarti.qualitaNonValida++; continue;
      }
      const bookingReason = selected.some(r=>r.stato!=='in_attesa') ? 'statoNonInAttesa'
        : selected.some(r=>r.corsa_id!=null) ? 'corsaGiaAssociata'
        : selected.some(r=>!positive(r.cliente_id)) ? 'clienteNonValido'
        : selected.some(r=>!positive(r.posti_richiesti)) ? 'postiNonValidi'
        : selected.some(r=>!numeric(r.prezzo) || Number(r.prezzo)<0) ? 'prezzoNonValido'
        : selected.some(r=>!r.payment_intent_id) ? 'paymentIntentMancante'
        : selected.some(r=>!Number.isFinite(millis(r.start_datetime))) ? 'dataRichiestaNonValida'
        : null;
      if (bookingReason) { scarti[bookingReason]++; continue; }
      scarti.ammesse++;
      const first=byNode.get(Number(ctx.plan.nodes[0]));
      const last=byNode.get(Number(ctx.plan.nodes.at(-1)));
      missioni.push({pixelOpportunitaId:Number(ctx.pixel_opportunita_id),
        pixelDirettriceId:Number(ctx.pixel_direttrice_id), pixelVersione:Number(ctx.versione),
        corridoioPixelId:ctx.engine_id,
        from:first,to:last,plan:ctx.plan,evaluation,departure:Number(evaluation.departure),
        arrival:Number(evaluation.arrival),kmMissione:ctx.plan.legs.reduce((a,l)=>a+Number(l.metres),0)/1000,
        peak:Number(evaluation.peak), requests:selected.map(r=>({id:Number(r.id),prezzo:Number(r.prezzo),prezzo_massimo_autorizzato:r.prezzo_massimo_autorizzato}))});
    }
    if (debugFiltri) {
      console.log('[PIXEL FILTRI]', {
        opportunitaId: ctx.pixel_opportunita_id,
        formazioniGenerate: formazioni.length,
        ...scarti,
        totaleControllato: Object.values(scarti).reduce((a,b)=>a+b,0),
        finestra: {
          start: new Date(ctx.window.start).toISOString(),
          end: new Date(ctx.window.end).toISOString()
        }
      });
    }
  }
  return {contexts,missioni,vehicles,nodi,registro,ricercaFermate,gruppiRichieste,
    fermatePerRichiesta,diagnosticaRaggruppamento};
}
// Percorso diagnostico esclusivamente read-only: nessun assemblaggio o persistenza.
// Il bridge verifica fermate, sequenza, routing, tempo e qualita per il tipo mezzo.
// La transizione verso la persistenza V2 richiede rivalidazione sotto lock.
async function diagnosticaMissioniFisiche({client,snapshot,maxTentativi=250}={}) {
  if (!Number.isSafeInteger(maxTentativi) || maxTentativi<1) fail('maxTentativi fisici non valido');
  const byId=new Map(snapshot.contexts.flatMap(ctx=>ctx.requests.map(r=>[Number(r.id),r])));
  const vehicleTypes=new Map();
  for (const v of snapshot.vehicles) {
    const tipoDb=String(v.tipo_veicolo??'').toLowerCase();
    const tipo=({station_wagon:'ncc',berlina:'ncc',sedan:'ncc',suv:'ncc',
      monovolume:'ncc',minivan:'ncc',ncc:'ncc',navetta:'navetta',
      minibus:'navetta',autobus:'autobus',bus:'autobus'})[tipoDb];
    if (!['ncc','navetta','autobus'].includes(tipo))
      fail(`tipo veicolo ${v.id} assente/non supportato: impossibile certificare le fermate`);
    const key=Number(v.id);
    if (vehicleTypes.has(key) && vehicleTypes.get(key).tipo!==tipo)
      fail(`tipo veicolo incoerente: ${key}`);
    vehicleTypes.set(key,{tipo,postiTotali:Number(v.posti_totali)});
  }
  const combinations=[];
  for (const m of snapshot.missioni) for (const [veicoloId,config] of vehicleTypes) {
    if (Number(m.peak)>config.postiTotali) continue;
    combinations.push({m,veicoloId,...config});
    if (combinations.length>maxTentativi)
      fail(`limite combinazioni fisiche (${maxTentativi}) superato: nessun risultato parziale`);
  }
  const diagnostica={tentativi:0,alternative:0,perVeicolo:[],scarti:[],
    nessunaScrittura:true,attivabile:false,completo:true};
  for (const {m,veicoloId,tipo,postiTotali} of combinations) {
    if (typeof m.corridoioPixelId!=='string' || !m.corridoioPixelId.trim())
      fail(`engine_id PIXEL autorevole assente: opportunita ${m.pixelOpportunitaId}`);
    const richieste=m.evaluation.requests.map(ref=>byId.get(Number(ref.id)));
    if (richieste.some(r=>!r)) fail('richiesta PIXEL mancante nel catalogo');
    const result=await preparaAlternativeFisicheFormazione({
      client,missionePixel:m,richieste,postiTotali,tipoVeicolo:tipo
    });
    diagnostica.tentativi++;
    const count=result.ok?result.alternativeFisiche.length:0;
    diagnostica.alternative+=count;
    diagnostica.perVeicolo.push({veicoloId,tipoVeicolo:tipo,
      pixelOpportunitaId:m.pixelOpportunitaId,
      corridoioPixelId:m.corridoioPixelId,alternativeFisiche:count,
      diagnostica:result.diagnostica??null});
    if (!result.ok) diagnostica.scarti.push({veicoloId,
      pixelOpportunitaId:m.pixelOpportunitaId,motivo:result.motivo});
  }
  return diagnostica;
}
function expectedFromMission(m, dbById) {
  return m.evaluation.requests.map(ref=>{
    const r=dbById.get(Number(ref.id));
    if (!r) fail('richiesta selezionata inesistente');
    return {id:Number(r.id),start:Number(ref.start),end:Number(ref.end),posti_richiesti:Number(r.posti_richiesti)};
  });
}
async function lockAndPersist(client, chosen, snapshot, mode, now) {
  await client.query('SELECT pg_advisory_xact_lock(734021,1)');
  const ids = chosen.richieste.map(Number).sort((a,b)=>a-b);
  if (!ids.length || new Set(ids).size!==ids.length || !arComplete(ids,snapshot.registro)) fail('vincoli A/R o richieste duplicati');
  const {rows:reserved}=await client.query(`SELECT richiesta_id FROM popbus_attivazione_richieste
    WHERE richiesta_id=ANY($1::integer[]) AND attiva=TRUE LIMIT 1`,[ids]);
  if (reserved.length) fail('richiesta gia riservata da altra attivazione');
  const commercial = await lockCommercialVehicle(client, chosen.veicolo);
  if (!commercial.allowed) throw Object.assign(new Error('Veicolo non autorizzato commercialmente'), {status:409,code:'COMMERCIAL_BOOKING_DENIED'});
  const {rows:vs}=await client.query("SELECT id,driver_id,posti_totali,coord,maggiorazione_riempimento_percentuale FROM veicolo WHERE id=$1 AND stato IS DISTINCT FROM 'eliminato' FOR UPDATE",[chosen.veicolo]);
  const v=vs[0];
  if (!v || !positive(v.driver_id)) fail('veicolo scomparso o titolare assente');
  const {rows:locked}=await client.query('SELECT * FROM richieste_pop_bus WHERE id=ANY($1::integer[]) ORDER BY id FOR UPDATE',[ids]);
  if (locked.length!==ids.length) fail('richieste non trovate');
  const dbById=new Map(locked.map(r=>[Number(r.id),r]));
  for (const r of locked) {
    if (r.stato!=='in_attesa' || r.corsa_id!=null || !positive(r.cliente_id) ||
      !positive(r.posti_richiesti) || !numeric(r.prezzo) || Number(r.prezzo)<0 ||
      !r.payment_intent_id || !numeric(millis(r.start_datetime))) fail('richiesta non prenotabile/pagamento incompleto: '+r.id);
  }
  // La validazione Stripe/wallet avviene solo in LIVE. Nessun accesso Stripe
  // e nessun commit in ROLLBACK_ONLY.

  // Rilettura di TUTTE le coppie A/R sotto il lock globale; niente mezze coppie.
  for (const r of locked.filter(x=>x.ar_vincolata===true)) {
    if (!r.ar_group_id) fail('A/R senza gruppo');
    const group=locked.filter(x=>String(x.ar_group_id)===String(r.ar_group_id));
    if (group.length!==2 || new Set(group.map(x=>x.ar_tratta)).size!==2 ||
        !group.some(x=>x.ar_tratta==='andata') || !group.some(x=>x.ar_tratta==='ritorno')) fail('A/R incompleta nel ciclo');
  }
  const missions=chosen._shadow?.missions;
  if (!Array.isArray(missions) || missions.length!==2) fail('candidato non multimissione');
  for (const m of missions) {
    const refs=m.evaluation.requests;
    if (!refs?.length || new Set(refs.map(x=>Number(x.id))).size!==refs.length) fail('richieste missione invalide');
    for (const ref of refs) {
      const r=dbById.get(Number(ref.id));
      if (!r || Number(r.start_node_id ?? r.origine_nodo_territoriale_id)!==Number(m.plan.nodes[ref.start]) ||
          Number(r.end_node_id ?? r.destinazione_nodo_territoriale_id)!==Number(m.plan.nodes[ref.end]) ||
          Math.abs(millis(r.start_datetime) - (m.departure+Number(m.evaluation.times[ref.start])))>expectedMs)
        fail('richiesta modificata o salita incompatibile: '+ref.id);
      const oldPrice=m.requests.find(x=>Number(x.id)===Number(ref.id))?.prezzo;
      if (Number(oldPrice)!==Number(r.prezzo)) fail('prezzo richiesta modificato: '+ref.id);
    }
    // Diagnostica della rivalidazione: preserva il vincolo di qualita'.
    const richiesteMissione = locked
      .filter(r => refs.some(ref => Number(ref.id) === Number(r.id)))
      .map(r => ({
        ...r,
        start_node_id: r.start_node_id ?? r.origine_nodo_territoriale_id,
        end_node_id: r.end_node_id ?? r.destinazione_nodo_territoriale_id
      }));
    const verificaQualita = verificaQualitaRichieste(m.plan, richiesteMissione);
    if (!verificaQualita.ok) {
      console.error('[PIXEL FIRST QUALITA RIVALIDAZIONE]', {
        opportunitaId: m.pixelOpportunitaId,
        nodiMissione: m.plan.nodes,
        richiesteIds: richiesteMissione.map(r => Number(r.id)),
        motivo: verificaQualita.motivo,
        richiestaId: verificaQualita.richiestaId,
        dettagli: verificaQualita
      });
      fail('qualita richiesta non valida');
    }
  }
  const {rows:tariffe}=await client.query(`SELECT euro_km FROM tariffe WHERE veicolo_id=$1 AND tipo='standard' AND euro_km>0 ORDER BY euro_km LIMIT 1 FOR SHARE`,[v.id]);
  if (!tariffe.length) fail('tariffa standard assente');
  const {rows:disponibilita}=await client.query(`SELECT start,fine,giorni_esclusi,inattivita,manual,
    ST_Y(COALESCE(coord,(SELECT coord FROM veicolo WHERE id=$1))::geometry) AS lat,
    ST_X(COALESCE(coord,(SELECT coord FROM veicolo WHERE id=$1))::geometry) AS lon
    FROM disponibilita_veicolo WHERE veicolo_id=$1 FOR UPDATE`,[v.id]);
  if (!disponibilita.length) fail('disponibilita assente');
  // Controlla anche che i nodi territoriali non siano cambiati dalla
  // fotografia PIXEL usata per il routing (coord e stato sotto FOR SHARE).
  const nodeIds=snapshot.nodi.map(n=>Number(n.id));
  const {rows:lockedNodes}=await client.query(`SELECT id,
    ST_Y(posizione::geometry) AS lat,ST_X(posizione::geometry) AS lon
    FROM nodi_territoriali WHERE id=ANY($1::bigint[]) AND attivo=TRUE FOR SHARE`,[nodeIds]);
  if (lockedNodes.length!==nodeIds.length) fail('nodi territoriali modificati');
  const lockedNodeMap=new Map(lockedNodes.map(n=>[Number(n.id),n]));
  for (const n of snapshot.nodi) {
    const current=lockedNodeMap.get(Number(n.id));
    if (!current || Math.abs(Number(n.lat)-Number(current.lat))>1e-7 ||
      Math.abs(Number(n.lon)-Number(current.lon))>1e-7) fail('coordinate dei nodi modificate');
  }
  const first=missions[0], second=missions[1];
  // Il mezzo puo' avere una base per turno; ogni configurazione viene rivalidata.
  const matched = disponibilita.find(d=>numeric(d.lat)&&numeric(d.lon)&&
    samePoint(d,{lat:chosen._shadow.baseLat,lon:chosen._shadow.baseLon}));
  // Il base point generato nel read-only e' nell'oggetto vehicle della proposta,
  // non in _shadow: salviamo explicitamente il punto nella fase di selezione.
  if (!matched) fail('base del mezzo cambiata dalla selezione');
  const base={lat:Number(matched.lat),lon:Number(matched.lon)};
  const approach=await movement(base,first.from);
  const transfer=await movement(first.to,second.from);
  const returnTrip=await movement(second.to,base);
  for (const [l,a,b,name] of [[approach,base,first.from,'avvicinamento'],
    [transfer,first.to,second.from,'trasferimento'],[returnTrip,second.to,base,'rientro']]) {
    checkLeg(l,a,b,name);
  }
  const waitingMs=second.departure - first.arrival - Number(transfer.seconds)*1000;
  if (waitingMs < 0) fail('trasferimento non temporalmente fattibile');
  const busyStart=first.departure-Number(approach.seconds)*1000;
  const busyEnd=second.arrival+Number(returnTrip.seconds)*1000;
  if (!(busyStart>now+60000 && busyEnd>busyStart)) {
    if (mode === 'ROLLBACK_ONLY') {
      console.error('[E2E DEBUG AVVICINAMENTO]', {
        now: new Date(now).toISOString(),
        firstDeparture: new Date(first.departure).toISOString(),
        approachSeconds: Number(approach.seconds),
        busyStart: new Date(busyStart).toISOString(),
        margineMinuti: (busyStart-now)/60000,
        busyEnd: new Date(busyEnd).toISOString()
      });
    }
    fail('avvicinamento gia iniziato');
  }
  if (!disponibilita.some(d=>numeric(d.lat)&&numeric(d.lon)&&samePoint(d,base)&&
       verificaTurnoVeicolo(d,busyStart,busyEnd))) fail('turno non copre il ciclo completo');
  if (await conflicts(client,v.id,busyStart,busyEnd)) fail('veicolo in conflitto');
  const plan=componiCicloInCorsa({
    missioni: missions.map(m=>({nodes:m.plan.nodes,legs:m.plan.legs,
      departure:m.departure,arrival:m.arrival,requests:expectedFromMission(m,dbById)})),
    trasferimenti:[{seconds:Number(transfer.seconds),metres:Number(transfer.metres),leg:transfer,
      attesaMinuti:waitingMs/60000}],
    nodi:snapshot.nodi,veicoloId:v.id,busyStart,busyEnd,approach,returnTrip,
    postiTotali:Number(v.posti_totali)
  });
  checkPlanGeometry(plan);
  const importi = ricaviPopbusPerRiempimento(locked, v, plan.evaluation.peak);
  const prezziRiempimento = locked.every(r => r.prezzo_massimo_autorizzato != null) ? importi : undefined;
  if (mode === 'LIVE') for (const r of locked) await verificaPagamento(client, r, importi[r.id]);
  const prezzi = Object.values(importi);
  const euroKm=Number(tariffe[0].euro_km);
  const economia=valutaEconomiaCiclo({ricaviRichiesteEuro:prezzi,
    kmAvvicinamento:approach.metres/1000,
    kmMissioni:missions.reduce((s,m)=>s+m.plan.legs.reduce((x,l)=>x+Number(l.metres),0)/1000,0),
    kmTrasferimenti:transfer.metres/1000,kmRitornoBase:returnTrip.metres/1000,
    euroKm,oreAttesa:waitingMs/3600000,
    costoAttesaOraEuro:Number(process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO || 0),
    altriCostiEuro:Number(process.env.POPBUS_PIXEL_ALTRI_COSTI_EURO || 0),
    margineMinimoEuro:Number(process.env.POPBUS_PIXEL_MARGINE_MINIMO_EURO || 0)});
  if (!economia.economicamenteAttivabile) fail('economia negativa: '+economia.margineEuro);
  // L'adapter richiede la transizione in_lavorazione nella medesima transazione.
  const {rowCount}=await client.query(`UPDATE richieste_pop_bus SET stato='in_lavorazione'
    WHERE id=ANY($1::integer[]) AND stato='in_attesa' AND corsa_id IS NULL`,[ids]);
  if (rowCount!==ids.length) fail('rivalidazione finale richieste fallita');
  const {piano,missioniPersistibili}=preparaCicloPixelPerPersistenza({
    plan,richiesteBloccate:locked.map(r=>({...r,stato:'in_lavorazione'})),
    opportunitaMissioni:missions.map(m=>({pixelOpportunitaId:m.pixelOpportunitaId,
      corridoioPixelId:m.corridoioPixelId})),
    veicoloId:v.id,postiTotali:Number(v.posti_totali),fingerprintRichiesta,economia
  });
  // La funzione di persistenza confronta anche versione e ID direttrice sotto lock PIXEL.
  missioniPersistibili.forEach((m,i)=>{
    m.pixelDirettriceId=missions[i].pixelDirettriceId;
    m.pixelVersione=missions[i].pixelVersione;
  });
  const expiresAt=new Date(Math.min(now+10*60000,busyStart));
  if (expiresAt.getTime()<=now) fail('offerta gia scaduta');
  const persistedPlan={...piano,
    missioni:piano.missioni.map((m,i)=>({...m,
      pixelOpportunitaId:Number(missions[i].pixelOpportunitaId),
      pixelDirettriceId:Number(missions[i].pixelDirettriceId),
      pixelVersione:Number(missions[i].pixelVersione),
      corridoioPixelId:missions[i].corridoioPixelId})),
    economia,prezziRiempimento,requestSnapshot:locked.map(r=>({id:Number(r.id),fingerprint:fingerprintRichiesta(r)}))};
  const {rows:acts}=await client.query(`INSERT INTO popbus_attivazioni
    (direttrice_id,pixel_opportunita_id,veicolo_id,autista_id,stato,partenza,arrivo,
     costo,ricavo,tariffa,piano,expires_at)
    VALUES(NULL,NULL,$1,$2,'in_attesa_autista',$3,$4,$5,$6,$7,$8::jsonb,$9)
    RETURNING id`,[v.id,v.driver_id,new Date(plan.evaluation.departure),
      new Date(plan.evaluation.arrival),economia.costoCompletoEuro,
      economia.ricavoLordoEuro,euroKm,JSON.stringify(persistedPlan),expiresAt]);
  const attivazioneId=acts[0]?.id;
  if (!positive(attivazioneId)) fail('attivazione non creata');
  await registraMissioniAttivazione(client,{attivazioneId,missioni:missioniPersistibili,pianoGlobale:persistedPlan});
  // acceptance filtra esplicitamente ar.attiva: persistenza relazionale usa DEFAULT.
  await client.query(`UPDATE popbus_attivazione_richieste SET attiva=TRUE WHERE attivazione_id=$1`,[attivazioneId]);
  const {rows:offers}=await client.query(`INSERT INTO offerte_autisti
    (direttrice_id,autista_id,attivazione_id,stato,expires_at)
    VALUES(NULL,$1,$2,'inviata',$3) RETURNING id`,[v.driver_id,attivazioneId,expiresAt]);
  if (!positive(offers[0]?.id)) fail('offerta non creata');
  return {attivazioneId,offertaId:offers[0].id,veicoloId:Number(v.id),autistaId:Number(v.driver_id),
    partenza:new Date(plan.evaluation.departure).toISOString(),
    startNodeId:Number(plan.nodes[0]),endNodeId:Number(plan.nodes.at(-1)),
    origineAddress:plan.coordinates[0]?.nome_nodo ?? null,
    destinazioneAddress:plan.coordinates.at(-1)?.nome_nodo ?? null,
    peak:Number(plan.evaluation.peak),richiestaIds:ids,
    opportunitaIds:missions.map(m=>m.pixelOpportunitaId),
    margineEuro:economia.margineEuro,modo:mode};
}

// Il generatore puro e' stato collaudato: non lo modifichiamo.
// Il servizio elimina prima le coppie non attivabili e lo invoca con una
// coppia alla volta. Ciascuna coppia valida rimane candidata: nessun TOP-K.
// Margine superiore = ricavi netti - COSTO MINIMO (soli km commerciali,
// nessun km tecnico, nessuna attesa). E' una condizione NECESSARIA:
// scartare qui non puo' eliminare un ciclo realmente redditizio.
async function selezionaCicloConPreflight({snapshot,veicoli,reader,now}) {
  const costi = {
    attesa: Number(process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO || 0),
    altri: Number(process.env.POPBUS_PIXEL_ALTRI_COSTI_EURO || 0),
    margineMinimo: Number(process.env.POPBUS_PIXEL_MARGINE_MINIMO_EURO || 0)
  };
  const blocchi=[];
  let blocco=[];
  let coppieTotali=0;
  const chiudiBlocco=()=>{
    if(!blocco.length) return;
    blocco.sort(confrontaCoppie);
    blocchi.push(blocco);
    blocco=[];
  };
  let saltateEconomia = 0, saltateAr = 0;
  const missioni = snapshot.missioni;
  // Limite operativo applicato ALLE coppie potenzialmente attivabili,
  // non alle combinazioni impossibili. Nessuna troncatura silenziosa.
  for (const v of veicoli) {
    for (const a of missioni) for (const b of missioni) {
      if (a === b || a.arrival > b.departure || a.departure <= now ||
          Number(a.peak)>Number(v.posti_totali) ||
          Number(b.peak)>Number(v.posti_totali)) continue;
      const ids = [...a.requests.map(r=>Number(r.id)),...b.requests.map(r=>Number(r.id))];
      if (new Set(ids).size!==ids.length) continue;
      if (!arComplete(ids,snapshot.registro)) {saltateAr++;continue;}
      let prezzi;
      try {
        prezzi = Object.values(ricaviPopbusPerRiempimento([...a.requests, ...b.requests], v, Math.max(a.peak, b.peak)));
      } catch {
        saltateEconomia++;
        continue;
      }
      const limiteSuperiore=valutaEconomiaCiclo({
        ricaviRichiesteEuro:prezzi,kmAvvicinamento:0,
        kmMissioni:a.kmMissione+b.kmMissione,kmTrasferimenti:0,
        kmRitornoBase:0,euroKm:Number(v.euroKm),oreAttesa:0,
        costoAttesaOraEuro:0,altriCostiEuro:costi.altri,
        margineMinimoEuro:costi.margineMinimo
      });
      if (!limiteSuperiore.economicamenteAttivabile) {saltateEconomia++;continue;}
      blocco.push({v,a,b,upperMargin:limiteSuperiore.margineEuro});
      coppieTotali++;
      if(blocco.length===limits.coppie) chiudiBlocco();
    }
  }
  chiudiBlocco();
  // Merge k-way: ordine globale identico al sort completo per il comparatore.
  // I blocchi rimangono in memoria: evita il blocco a 1200 ma NON limita
  // la memoria totale. I limiti su formazioni/veicoli restano attivi.
  let migliorCiclo=null, cicliValutati=0, coppieConRouting=0;
  const diagnosticaEconomica = process.env.POPBUS_PIXEL_DIAGNOSTICA === '1';
  let scartatiEconomiaFinale = 0;
  const peggioriAmmissibili = []; // migliori margini fra i cicli non attivabili
  const addScartoEconomico = (entry) => {
    if (!diagnosticaEconomica) return;
    peggioriAmmissibili.push(entry);
    peggioriAmmissibili.sort((a,b) => b.margineEuro-a.margineEuro);
    if (peggioriAmmissibili.length > 5) peggioriAmmissibili.length = 5;
  };
  // Cache condivisa anche fra invocazioni del generatore puro.
  const rotte=new Map(); let chiamateRouting=0;
  async function movimentoCondiviso(from,to) {
    const key=`${Number(from.lat)},${Number(from.lon)}>${Number(to.lat)},${Number(to.lon)}`;
    if (rotte.has(key)) return rotte.get(key);
    if (chiamateRouting >= limits.routing)
      fail(`budget routing (${limits.routing}) esaurito: nessun risultato parziale`);
    chiamateRouting++;
    const risultato=await movement(from,to);
    rotte.set(key,risultato);
    return risultato;
  }
  const rows=snapshot.vehicles;
  for (const p of unisciBlocchiOrdinati(blocchi)) {
    // Limite superiore certificato: nessuna coppia rimanente puo' superare
    // il migliore gia' trovato; non serve un'esplorazione incompleta.
    if (migliorCiclo && p.upperMargin <
        Number(migliorCiclo._shadow.economia.margineEuro)) break;
    coppieConRouting++;
    const result=await generaCicliDueMissioniShadow({missions:[p.a,p.b],
      vehicles:[p.v],movement:movimentoCondiviso,
      isAvailable:async(v,a,b)=>rows.some(d=>Number(d.id)===Number(v.id) &&
        samePoint(d,v) && verificaTurnoVeicolo(d,a,b)),
      hasConflicts:async(v,a,b)=>conflicts(reader,v.id,a,b),
      now,maxPairs:2,maxRoutingCalls:3,costoAttesaOraEuro:costi.attesa});
    for (const c of result.cicli) {
      cicliValutati++;
      // Il generatore calcola economia base. Aggiungiamo gli altri costi
      // e la soglia di margine configurabili PRIMA della selezione.
      const completa=valutaEconomiaCiclo({
        ricaviRichiesteEuro: Object.values(ricaviPopbusPerRiempimento(
          [...p.a.requests, ...p.b.requests], p.v, Math.max(p.a.peak, p.b.peak))),
        kmAvvicinamento:Number(c._shadow.approach.metres)/1000,
        kmMissioni:p.a.kmMissione+p.b.kmMissione,
        kmTrasferimenti:Number(c._shadow.transfer.metres)/1000,
        kmRitornoBase:Number(c._shadow.returnTrip.metres)/1000,
        euroKm:Number(p.v.euroKm),oreAttesa:c._shadow.waitingHours,
        costoAttesaOraEuro:costi.attesa,altriCostiEuro:costi.altri,
        margineMinimoEuro:costi.margineMinimo
      });
      if (!completa.economicamenteAttivabile) {
        scartatiEconomiaFinale++;
        addScartoEconomico({
          veicoloId:Number(p.v.id),
          opportunitaIds:[Number(p.a.pixelOpportunitaId),Number(p.b.pixelOpportunitaId)],
          richiestaIds:[...p.a.requests,...p.b.requests].map(r=>Number(r.id)),
          euroKm:Number(p.v.euroKm),
          kmAvvicinamento:Number(c._shadow.approach.metres)/1000,
          kmMissioni:p.a.kmMissione+p.b.kmMissione,
          kmTrasferimenti:Number(c._shadow.transfer.metres)/1000,
          kmRitornoBase:Number(c._shadow.returnTrip.metres)/1000,
          oreAttesa:c._shadow.waitingHours,
          ricavoLordoEuro:completa.ricavoLordoEuro,
          ricavoNettoEuro:completa.ricavoNettoEuro,
          costoCompletoEuro:completa.costoCompletoEuro,
          margineEuro:completa.margineEuro,
          sogliaAttivazioneLordaEuro:completa.sogliaAttivazioneLordaEuro,
          deficitLordoEuro:Math.max(0, Math.round((completa.sogliaAttivazioneLordaEuro-completa.ricavoLordoEuro)*100)/100)
        });
        continue;
      }
      c._shadow.economia=completa;
      if (!migliorCiclo || completa.margineEuro > migliorCiclo._shadow.economia.margineEuro)
        migliorCiclo=c;
    }
  }
  if (diagnosticaEconomica) {
    console.log('[PIXEL ECONOMIA DIAGNOSTICA]', JSON.stringify({
      coppieDopoPreflight:coppieTotali,
      blocchiOrdinati:blocchi.length,
      saltateEconomiaPreflight:saltateEconomia,
      coppieConRouting,
      cicliValutati,
      cicliNonAttivabiliEconomiaFinale:scartatiEconomiaFinale,
      cicliNonRestituitiDaShadow:coppieConRouting-cicliValutati,
      miglioriCinqueNonAttivabili:peggioriAmmissibili
    },null,2));
  }
  return {chosen:migliorCiclo,cicliValutati,coppiePotenziali:coppieTotali,
    coppieConRouting,saltateEconomia,saltateAr,chiamateRouting};
}

// Gestione delle scadenze, identica al worker esistente, con lock condiviso.
// Solo LIVE: in ROLLBACK_ONLY non si altera alcuno stato duraturo.
async function pulisciScadenzeLive(pool) {
  const client=await pool.connect();
  let tx=false;
  try {
    await client.query('BEGIN');tx=true;
    await client.query('SELECT pg_advisory_xact_lock(734021,1)');
    const {rows}=await client.query(`UPDATE popbus_attivazioni SET stato='scaduta'
      WHERE stato='in_attesa_autista' AND expires_at<=NOW() RETURNING id`);
    for (const row of rows) {
      await client.query(`UPDATE popbus_attivazione_richieste SET attiva=FALSE
        WHERE attivazione_id=$1`,[row.id]);
      await client.query(`UPDATE offerte_autisti SET stato='scaduta'
        WHERE attivazione_id=$1 AND stato='inviata'`,[row.id]);
      await client.query(`UPDATE richieste_pop_bus r SET stato='in_attesa'
        FROM popbus_attivazione_richieste ar
        WHERE ar.attivazione_id=$1 AND ar.richiesta_id=r.id
          AND r.stato='in_lavorazione' AND r.corsa_id IS NULL`,[row.id]);
    }
    await client.query('COMMIT');tx=false;
    return rows.length;
  } catch(error) {if(tx)await client.query('ROLLBACK');throw error;}
  finally {client.release();}
}

export async function processaPixelFirstMultimissione({
  pool,
  now = Date.now(),
  mode = 'ROLLBACK_ONLY',
  rollbackTestHook = null,
  physicalShadow = false,
  physicalCycleShadow = false,
  physicalTransactionTest = false,
  physicalPersistenceTest = false,
  physicalShadowBridge = null,
  physicalShadowRouting = null,
  physicalOpportunityIds = null,
  historicalPhysicalShadow = false,
  canaryScope = null
} = {}) {
  const canary = canaryScope === null ? null : validateCanaryScope(canaryScope);
  if (canary && (mode !== 'LIVE' || process.env.POPBUS_PIXEL_CANARY_APPROVED !== '1' ||
      process.env.POPBUS_PIXEL_FIRST_ENABLED !== 'false' || process.env.POPBUS_WORKER_ENABLED !== 'false' ||
      process.env.PIXEL_FIRST_PIPELINE_ENABLED !== '0' || process.env.POPBUS_PIXEL_FIRST_MODE !== 'ROLLBACK_ONLY' ||
      process.env.POPBUS_PIXEL_OBSERVATION_ONCE_ALLOWED !== '0' ||
      ['POPBUS_PIXEL_FIRST_LIVE_APPROVED','PIXEL_FIRST_PIPELINE_LIVE_APPROVED','PIXEL_OPERATIONAL_LIVE_APPROVED']
        .some(key => process.env[key] !== '0')))
    fail('canary non autorizzato o worker automatico attivo');
  if (physicalShadowRouting !== null && (typeof physicalShadowRouting !== 'function' ||
      !physicalShadow || mode !== 'ROLLBACK_ONLY' || physicalTransactionTest ||
      physicalPersistenceTest || rollbackTestHook !== null || historicalPhysicalShadow))
    fail('routing osservazione consentito solo in SHADOW corrente senza writer');
  // Il filtro opportunita e' disponibile soltanto nel percorso fisico SHADOW.
  if (physicalCycleShadow !== false && physicalCycleShadow !== true) fail('physicalCycleShadow non booleano');
  if (physicalCycleShadow && (!physicalShadow || mode !== 'ROLLBACK_ONLY' || rollbackTestHook !== null))
    fail('physicalCycleShadow richiede physicalShadow ROLLBACK_ONLY senza hook');
  if (typeof physicalTransactionTest !== 'boolean') fail('physicalTransactionTest non booleano');
  if (typeof physicalPersistenceTest !== 'boolean') fail('physicalPersistenceTest non booleano');
  if (physicalPersistenceTest && !physicalTransactionTest) fail('physicalPersistenceTest richiede physicalTransactionTest');
  if (physicalTransactionTest) {
    if (!physicalShadow || !physicalCycleShadow || mode !== 'ROLLBACK_ONLY' || rollbackTestHook !== null) fail('physicalTransactionTest richiede SHADOW ROLLBACK_ONLY senza hook');
  }
  if (physicalOpportunityIds !== null) {
    if (physicalShadow !== true || mode !== 'ROLLBACK_ONLY' || rollbackTestHook !== null)
      fail('physicalOpportunityIds consentito solo in physicalShadow ROLLBACK_ONLY');
    if (!Array.isArray(physicalOpportunityIds) ||
        physicalOpportunityIds.length === 0 ||
        physicalOpportunityIds.length > limits.opportunita ||
        physicalOpportunityIds.some(x => !positive(x)) ||
        new Set(physicalOpportunityIds.map(Number)).size !== physicalOpportunityIds.length)
      fail('physicalOpportunityIds non validi');
  }
  if (physicalShadowBridge != null && (physicalShadow !== true || mode !== 'ROLLBACK_ONLY' || rollbackTestHook != null || typeof physicalShadowBridge !== 'function'))
    fail('bridge diagnostico consentito solo in physicalShadow ROLLBACK_ONLY');
  if (typeof historicalPhysicalShadow !== 'boolean') fail('historicalPhysicalShadow non booleano');
  if (historicalPhysicalShadow && (mode !== 'ROLLBACK_ONLY' || physicalShadow !== true || physicalCycleShadow !== false || physicalTransactionTest !== false || physicalPersistenceTest !== false || physicalOpportunityIds === null || rollbackTestHook !== null || physicalShadowBridge !== null))
    fail('diagnostica storica consentita solo in physicalShadow ROLLBACK_ONLY isolato');
  if (physicalShadow && (mode!=='ROLLBACK_ONLY' || rollbackTestHook!=null))
    fail('physicalShadow richiede ROLLBACK_ONLY senza hook di scrittura');

  if (rollbackTestHook != null && (mode !== 'ROLLBACK_ONLY' || typeof rollbackTestHook !== 'function'))
    fail('hook diagnostico consentito soltanto in ROLLBACK_ONLY');
  if (!pool?.connect) fail('pool mancante');
  if (!['ROLLBACK_ONLY','LIVE'].includes(mode)) fail('modalita invalida');
  // Non confondere LIVE con un collaudo autorizzato: il flag e' opt-in esplicito.
  if (mode==='LIVE' && ((!canary && process.env.POPBUS_PIXEL_FIRST_LIVE_APPROVED!=='1') ||
      process.env.POPBUS_MULTIMISSION_ACCEPTANCE_TEST!=='true' ||
      process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO==null))
    fail('LIVE bloccato: richiede approvazione e acceptance multimissione');
  if (![process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO ?? 0,
    process.env.POPBUS_PIXEL_ALTRI_COSTI_EURO ?? 0,
    process.env.POPBUS_PIXEL_MARGINE_MINIMO_EURO ?? 0].every(x=>numeric(x)&&Number(x)>=0))
    fail('configurazione costi non valida');
  const nowMs=Number(now);
  if (!Number.isFinite(nowMs)) fail('timestamp invalido');
  if (mode==='LIVE' && !canary) await pulisciScadenzeLive(pool);
  let canaryRoutingBlocked = false;
  const canaryRoutes = new Map();
  const canaryDeadline = canary ? performance.now() + 30000 : null;
  const routing = canary ? async (from,to) => {
    const key = JSON.stringify([from.lat,from.lon,to.lat,to.lon]);
    if (canaryRoutes.has(key)) return canaryRoutes.get(key);
    if (canaryRoutes.size >= 8 || performance.now() >= canaryDeadline) {
      canaryRoutingBlocked = true;
      fail('canary budget routing esaurito');
    }
    const pending = movement(from,to).catch(error => {
      canaryRoutingBlocked = true;
      throw error;
    });
    canaryRoutes.set(key,pending);
    return pending;
  } : physicalShadowRouting;
  const reader=await pool.connect();
  let readTx=false, snapshot, chosen, cyclesCount=0, physicalResult=null, cicloFisicoLive=null, bundleFisicoLive=null;
  try {
    await reader.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    readTx=true;
    if (canary) {
      const { rows } = await reader.query(
        'SELECT 1 FROM popbus_attivazione_missioni WHERE pixel_opportunita_id = $1 LIMIT 1',
        [canary.opportunityId]
      );
      if (rows.length) fail('opportunita canary gia utilizzata');
    }
    snapshot = await candidates(
      reader,
      nowMs,
      canary ? [canary.opportunityId] : physicalShadow && physicalOpportunityIds !== null
        ? physicalOpportunityIds.map(Number)
        : null,
      historicalPhysicalShadow,
      canary,
      (mode === 'LIVE' || physicalShadow) && !canary &&
        !historicalPhysicalShadow && !physicalShadowBridge
    );
    const scopedIds = canary ? [canary.opportunityId] : physicalOpportunityIds;
    if (routing && scopedIds !== null) {
      const found = new Set(snapshot.contexts.map(c=>Number(c.pixel_opportunita_id)));
      if (found.size !== scopedIds.length || scopedIds.some(id=>!found.has(Number(id))) ||
          snapshot.contexts.some(c=>c.window.end<=nowMs || c.requests.some(r=>r.conferma_entro!=null && new Date(r.conferma_entro).getTime()<=nowMs)))
        fail('perimetro osservazione mancante o scaduto');
    }
    // Diagnostica esclusivamente SHADOW: controlla la propagazione dell'engine_id PIXEL.
    // Non modifica snapshot, non interroga ulteriormente il DB e non abilita LIVE.
    if (physicalShadow) {
      console.log('[PIXEL SNAPSHOT ENGINE ID]', {
        contesti: snapshot.contexts.map(ctx => ({
          opportunitaId: ctx.pixel_opportunita_id,
          direttriceId: ctx.pixel_direttrice_id,
          engineId: ctx.engine_id
        })),
        missioni: snapshot.missioni.slice(0, 5).map(m => ({
          opportunitaId: m.pixelOpportunitaId,
          direttriceId: m.pixelDirettriceId,
          corridoioPixelId: m.corridoioPixelId,
          tipo: typeof m.corridoioPixelId
        }))
      });
    }
    if (mode === 'ROLLBACK_ONLY') {
      console.log('[PIXEL FIRST DIAGNOSTICA]', {
        timestamp: new Date(nowMs).toISOString(),
        contestiPixel: snapshot.contexts.length,
        missioniCandidate: snapshot.missioni.length,
        veicoliCandidati: snapshot.vehicles.length,
        nodiTerritoriali: snapshot.nodi.length
      });
    }
    if (physicalShadow || mode === 'LIVE') {
      const maxCombinazioni = mode === 'LIVE'
        ? process.env.POPBUS_PIXEL_LIVE_MAX_COMBINAZIONI
        : process.env.POPBUS_SHADOW_MAX_COMBINAZIONI;
      const fisiche = await preparaCandidatiFisiciMultimissione({
        client: reader,
        snapshot,
        ...(routing ? {routing} : {}),
        riusaFermate: mode === 'ROLLBACK_ONLY' &&
          (process.env.POPBUS_SHADOW_STOP_CANDIDATES_CACHE ?? '1') === '1',
        maxTentativi: Number(mode === 'LIVE'
          ? (process.env.POPBUS_PIXEL_LIVE_MAX_TENTATIVI ?? 600)
          : (process.env.POPBUS_SHADOW_MAX_TENTATIVI ?? 600)),
        maxCombinazioni: maxCombinazioni === undefined ? undefined : Number(maxCombinazioni),
        ...(physicalShadowBridge ? {bridge: physicalShadowBridge} : {})
      });
      const interrottoPerBudget = fisiche.diagnostica.interrottoPerBudget === true;
      if (interrottoPerBudget && mode === 'LIVE') {
        const { budgetEsaurito, combinazioniResidue, tentativi, calcoliFisici } = fisiche.diagnostica;
        const diagnostica = {
          completo:false, interrottoPerBudget, budgetEsaurito, combinazioniResidue,
          tentativi, calcoliFisici
        };
        console.warn('[PIXEL FIRST LIVE] Ricerca fisica incompleta', diagnostica);
        return {modalita:mode, offerte:0, persistita:false, attivabile:false,
          parziale:true, motivo:'BUDGET_FISICO_ESAURITO', diagnostica};
      }
      const timeShadowEnabled = !interrottoPerBudget && mode === 'ROLLBACK_ONLY' &&
        process.env.POPBUS_SHADOW_MULTIMISSION_TIME === '1';
      const finestreFisicheShadow = timeShadowEnabled
        ? diagnosticaFinestreCandidatiFisiciShadow({ candidati:fisiche.candidati, contexts:snapshot.contexts })
        : null;
      // Il test storico dei candidati resta invariato se physicalCycleShadow=false.
      // La selezione dei cicli e' un secondo livello diagnostico esplicitamente opt-in.
      const coppieTemporaliShadow = timeShadowEnabled
        ? diagnosticaCoppieFisicheTemporaliShadow({ finestre:finestreFisicheShadow })
        : null;
      let selezioneFisica = null;
      if (!interrottoPerBudget && (physicalCycleShadow || mode === 'LIVE')) {
        if (fisiche.diagnostica.completo !== true || fisiche.parziale === true)
          fail('selezione cicli vietata su candidati fisici incompleti');
        const veicoliUnici = new Map();
        for (const v of snapshot.vehicles) {
          const precedente = veicoliUnici.get(Number(v.id));
          if (precedente && (!samePoint(precedente,v) ||
              Number(precedente.euro_km) !== Number(v.euro_km) ||
              Number(precedente.posti_totali) !== Number(v.posti_totali)))
            fail('configurazioni veicolo divergenti: selezione fisica non certificabile');
          veicoliUnici.set(Number(v.id),v);
        }
        // Cache opzionale degli impegni: attiva solo nel selettore fisico SHADOW.
        // La query avviene dentro la stessa transazione REPEATABLE READ READ ONLY.
        // La rivalidazione transazionale finale continua a usare la query SQL originale.
        const usaIndiceImpegni =
          mode === 'ROLLBACK_ONLY' && (process.env.POPBUS_SHADOW_COMMITMENTS_CACHE ?? '1') === '1';

        const indiceImpegni = usaIndiceImpegni
          ? await caricaImpegniVeicoliShadow(
              reader,
              [...veicoliUnici.keys()]
            )
          : null;

        if (indiceImpegni) {
          console.log('[POPBUS SHADOW IMPEGNI VEICOLI]', {
            cache: true,
            ...indiceImpegni.diagnostica
          });
        }

        const costi = {
          costoAttesaOraEuro:Number(process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO ?? 0),
          altriCostiEuro:Number(process.env.POPBUS_PIXEL_ALTRI_COSTI_EURO ?? 0),
          margineMinimoEuro:Number(process.env.POPBUS_PIXEL_MARGINE_MINIMO_EURO ?? 0)
        };
        // Cached checks resolve immediately: periodically let Node process I/O.
        // No candidate or validation is skipped; the reader snapshot stays fixed.
        let ultimoRilascioEventLoop = performance.now();
        const cediEventLoopShadow = async()=>{
          if (performance.now() - ultimoRilascioEventLoop < 8) return;
          await new Promise(resolve=>setImmediate(resolve));
          ultimoRilascioEventLoop = performance.now();
        };
        const walletBundleTest=mode==='LIVE'&&!canary&&(walletOperationalTestEnabled()||operationalMode()==='LIVE');
        const walletIds=walletBundleTest?new Set((await reader.query("SELECT r.id FROM public.richieste_pop_bus r JOIN public.wallet_checkout_extended w ON w.id=r.ar_group_id JOIN public.utente u ON u.id=w.cliente_id WHERE r.ar_vincolata IS TRUE AND r.stato='in_attesa' AND r.payment_intent_id LIKE 'wext:%' AND w.operativa AND w.stato='riservata' AND COALESCE(to_jsonb(w)->>'ambiente_checkout','TEST')=$1 AND (($1='TEST' AND u.ambiente_operativo='test') OR ($1='LIVE' AND u.ambiente_operativo IN ('produzione','non_classificato')))",[operationalMode()])).rows.map(r=>Number(r.id))):new Set();
        selezioneFisica = await selezionaCicliFisiciShadow({
          ...(walletBundleTest?{maxRisultati:500}:{}),
          contrattoRoutingFisicoV2: true,
          candidati:fisiche.candidati,
          vehicles:[...veicoliUnici.values()],
          now:nowMs,
          movement: routing ?? movement,
          isAvailable:async(v,start,end)=>{
            if (indiceImpegni) await cediEventLoopShadow();
            return snapshot.vehicles.some(d=>
              Number(d.id)===Number(v.id) && samePoint(d,v) &&
              verificaTurnoVeicolo(d,start,end));
          },
          hasConflicts:async(v,start,end)=>{
            if (!indiceImpegni) return conflicts(reader,v.id,start,end);
            await cediEventLoopShadow();
            return verificaConflittoInMemoria(indiceImpegni,v.id,start,end);
          },
          validateSingle:async(a)=>{
            const ids=a.requests.map(r=>Number(r.id));
            return new Set(ids).size===ids.length && (walletBundleTest?walletArCycleEligible(ids,snapshot.registro,walletIds):arComplete(ids,snapshot.registro));
          },
          validatePair:async(a,b)=>{
            const ids=[...a.requests,...b.requests].map(r=>Number(r.id));
            return new Set(ids).size===ids.length && (walletBundleTest?walletArCycleEligible(ids,snapshot.registro,walletIds):arComplete(ids,snapshot.registro));
          },
          ...(snapshot.gruppiRichieste?.size ? {
            riassegnaEquivalenti:(a,b) => riassegnaRichiesteEquivalenti(
              a,b,snapshot.gruppiRichieste,snapshot.fermatePerRichiesta)
          } : {}),
          ...costi
        });
        if (mode === 'LIVE') {
          if (canary && (canaryRoutingBlocked || selezioneFisica.diagnostica?.completo !== true))
            fail('selezione canary incompleta');
          if(walletBundleTest){const selected=selectWalletArPhysicalBundle(selezioneFisica.miglioriCicli,snapshot.registro,walletIds);if(selected.length===2)bundleFisicoLive=selected;else cicloFisicoLive=selected[0]??null;}else cicloFisicoLive = selezioneFisica.migliorCiclo;
        }
      }
      physicalResult = {
        modalita:mode,
        percorso:physicalCycleShadow
          ? 'PIXEL_FERMATE_FISICHE_CICLI_SHADOW_V2'
          : 'PIXEL_FERMATE_FISICHE_CANDIDATI_V2',
        missioniCandidateFisiche:fisiche.candidati.length,
        diagnostica:fisiche.diagnostica,
        ...(snapshot.diagnosticaRaggruppamento?.length
          ? {raggruppamentoFormazioni:snapshot.diagnosticaRaggruppamento} : {}),
        candidati:fisiche.candidati,
        ...(timeShadowEnabled ? { finestreFisicheShadow: finestreFisicheShadow.map(x => ({ pixelOpportunitaId:x.candidato.pixelOpportunitaId, vehicleId:x.candidato.vehicleId, richiestaIds:x.candidato.requests.map(r => Number(r.id)), temporalShadow:x.temporalShadow })) } : {}),
        ...(timeShadowEnabled ? {coppieTemporaliShadow} : {}),
        ...(physicalCycleShadow ? {selezioneFisica} : {}),
        ...(interrottoPerBudget ? {parziale:true, motivo:'BUDGET_FISICO_ESAURITO'} : {}),
        offerte:0,
        dbWrites:0,
        attivabile:false
      };
    }
    if (!physicalShadow && mode === 'ROLLBACK_ONLY') {
    if (!snapshot.missioni.length || !snapshot.vehicles.length) {
      return {modalita:mode,offerte:0,motivo:'nessuna formazione/veicolo PIXEL candidato'};
    }
    const rowsPerVehicle=new Map();
    for (const v of snapshot.vehicles) {
      const existing=rowsPerVehicle.get(Number(v.id));
      if (existing && (!samePoint(existing,v) || Number(existing.euro_km)!==Number(v.euro_km)))
        fail('veicolo con basi diverse nelle disponibilita: selezione ambigua');
      if (!existing) rowsPerVehicle.set(Number(v.id),v);
    }
    const selezione=await selezionaCicloConPreflight({snapshot,
      veicoli:[...rowsPerVehicle.values()].map(v=>({...v,euroKm:Number(v.euro_km)})),
      reader,now:nowMs});
    cyclesCount=selezione.cicliValutati;
    if (!selezione.chosen) return {modalita:mode,offerte:0,
      motivo:'nessun ciclo economicamente attivabile e A/R completo',
      ...selezione,chosen:undefined};
    chosen=selezione.chosen;
    const vehicle=rowsPerVehicle.get(Number(chosen.veicolo));
    chosen._shadow.baseLat=Number(vehicle.lat);
    chosen._shadow.baseLon=Number(vehicle.lon);
    } // fine percorso territoriale V1
  } finally {
    // Rilasciare il reader PRIMA di pool.connect() per il writer:
    // pool con max=1 non deve creare deadlock applicativo.
    try {if(readTx) await reader.query('ROLLBACK');} finally {reader.release();}
  }
  if (physicalShadow) {
    if (!physicalResult) fail('risultato fisico mancante');
    if (!physicalTransactionTest) return physicalResult;
    const ciclo = physicalResult.selezioneFisica?.migliorCiclo;
    if (!ciclo) return {...physicalResult, testTransazionale:{eseguito:false,motivo:'nessun ciclo fisico selezionato'}};
    if (physicalPersistenceTest) {
      const testPersistenza = await collaudaPersistenzaCicloFisicoV2({
        pool, ciclo, mode: 'ROLLBACK_ONLY', now: nowMs
      });
      return {...physicalResult, testPersistenza};
    }
    const testTransazionale = await verificaCicloFisicoTransazionale({
      pool,
      ciclo,
      mode: 'ROLLBACK_ONLY',
      costoAttesaOraEuro: Number(process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO ?? 0),
      altriCostiEuro: Number(process.env.POPBUS_PIXEL_ALTRI_COSTI_EURO ?? 0),
      margineMinimoEuro: Number(process.env.POPBUS_PIXEL_MARGINE_MINIMO_EURO ?? 0)
    });
    return {...physicalResult, testTransazionale};
  }
  if (mode === 'LIVE') {
    assertPixelRoutingBudget();
    if (!cicloFisicoLive&&!bundleFisicoLive) return {modalita:mode,offerte:0,persistita:false,motivo:'nessun ciclo fisico V2 attivabile'};
    if (canary) assertCanaryCycle(canary,cicloFisicoLive);
    const writerFisico = await pool.connect();
    let txFisica = false;
    try {
      await writerFisico.query(canary ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN');
      txFisica = true;
       await writerFisico.query("SET LOCAL lock_timeout = '5s'");
       await writerFisico.query("SET LOCAL statement_timeout = '90s'");
      const result = bundleFisicoLive?await persistiBundleFisicoWalletARInTransazioneV2({client:writerFisico,cicli:bundleFisicoLive,now:Date.now()}):await persistiCicloFisicoLiveInTransazioneV2({
        client:writerFisico, ciclo:cicloFisicoLive, now:Date.now(),
        canaryScope:canary,
        costoAttesaOraEuro:Number(process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO ?? 0),
        altriCostiEuro:Number(process.env.POPBUS_PIXEL_ALTRI_COSTI_EURO ?? 0),
        margineMinimoEuro:Number(process.env.POPBUS_PIXEL_MARGINE_MINIMO_EURO ?? 0)
      });
      await writerFisico.query('COMMIT');
      txFisica = false;
      return {...result,modalita:mode,persistita:true,offerte:bundleFisicoLive?result.offerte:1};
    } catch(error) {
      if(txFisica) await writerFisico.query('ROLLBACK');
      throw error;
    } finally {writerFisico.release();}
  }
  // UNA attivazione per invocazione. Nessun riuso di altre candidate dallo snapshot.
  const writer=await pool.connect();
  let writeTx=false;
  try {
    await writer.query('BEGIN');
    writeTx=true;
    if (mode==='ROLLBACK_ONLY') {
      await writer.query("SET LOCAL lock_timeout = '5s'");
      await writer.query("SET LOCAL statement_timeout = '90s'");
    }
    const result=await lockAndPersist(writer,chosen,snapshot,mode,Date.now());
    if (rollbackTestHook) {
      // Hook solo di test: vietare il controllo della transazione al callback.
      const testClient = {query: (sql,params) => {
        const q=typeof sql==='string' ? sql : String(sql?.text ?? '');
        if (/\b(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION|SET\s+(?:SESSION|ROLE))\b/i.test(q))
          fail('comando transazionale non consentito nel test hook');
        return writer.query(sql,params);
      }};
      await rollbackTestHook(testClient,result);
    }
    await writer.query(mode==='LIVE'?'COMMIT':'ROLLBACK');
    writeTx=false;
    return {...result,persistita:mode==='LIVE',cicliValutati:cyclesCount};
  } catch(error) {
    if(writeTx) await writer.query('ROLLBACK');
    throw error;
  } finally {writer.release();}
}


/**
 * TURENTU - Collaudo E2E PIXEL -> POPBUS V2.
 *
 * Richiede un client PostgreSQL con transazione
 * READ WRITE gia aperta dal chiamante.
 *
 * Non apre, conferma, annulla o rilascia transazioni.
 * L'orchestratore E2E deve garantire ROLLBACK.
 */
export async function collaudaPixelFirstInTransazione({
  client,
  now = Date.now(),
  opportunityIds
} = {}) {
  if (!client || typeof client.query !== 'function') {
    fail('client E2E obbligatorio');
  }

  if (
    !Array.isArray(opportunityIds) ||
    opportunityIds.length === 0 ||
    opportunityIds.length > limits.opportunita ||
    opportunityIds.some(id => !positive(id)) ||
    new Set(opportunityIds.map(Number)).size !== opportunityIds.length
  ) {
    fail('opportunityIds E2E non validi');
  }

  const nowMs = millis(now);

  if (!Number.isFinite(nowMs)) {
    fail('timestamp E2E non valido');
  }

  const costs = [
    process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO ?? 0,
    process.env.POPBUS_PIXEL_ALTRI_COSTI_EURO ?? 0,
    process.env.POPBUS_PIXEL_MARGINE_MINIMO_EURO ?? 0
  ];

  if (!costs.every(x => numeric(x) && Number(x) >= 0)) {
    fail('configurazione costi non valida');
  }

  const snapshot = await candidates(
    client,
    nowMs,
    opportunityIds.map(Number)
  );

  const expectedIds = new Set(opportunityIds.map(Number));

  for (const ctx of snapshot.contexts) {
    if (!expectedIds.has(Number(ctx.pixel_opportunita_id))) {
      fail('opportunita estranea al test E2E');
    }
  }

  const diagnostica = {
    modalita: 'E2E_ROLLBACK',
    contestiPixel: snapshot.contexts.length,
    missioniCandidate: snapshot.missioni.length,
    veicoliCandidati: snapshot.vehicles.length
  };

  if (!snapshot.missioni.length || !snapshot.vehicles.length) {
    return {
      ...diagnostica,
      offerte: 0,
      motivo: 'nessuna formazione o veicolo candidato'
    };
  }

  const rowsPerVehicle = new Map();

  for (const v of snapshot.vehicles) {
    const existing = rowsPerVehicle.get(Number(v.id));

    if (
      existing &&
      (
        !samePoint(existing, v) ||
        Number(existing.euro_km) !== Number(v.euro_km)
      )
    ) {
      fail('veicolo con basi diverse nelle disponibilita');
    }

    if (!existing) {
      rowsPerVehicle.set(Number(v.id), v);
    }
  }

  const selezione = await selezionaCicloConPreflight({
    snapshot,
    veicoli: [...rowsPerVehicle.values()].map(v => ({
      ...v,
      euroKm: Number(v.euro_km)
    })),
    reader: client,
    now: nowMs
  });

  if (!selezione.chosen) {
    return {
      ...diagnostica,
      offerte: 0,
      motivo: 'nessun ciclo economicamente attivabile',
      cicliValutati: selezione.cicliValutati,
      coppiePotenziali: selezione.coppiePotenziali,
      coppieConRouting: selezione.coppieConRouting,
      saltateEconomia: selezione.saltateEconomia,
      saltateAr: selezione.saltateAr
    };
  }

  const chosen = selezione.chosen;

  const vehicle = rowsPerVehicle.get(Number(chosen.veicolo));

  if (!vehicle) {
    fail('veicolo selezionato assente dallo snapshot');
  }

  chosen._shadow.baseLat = Number(vehicle.lat);
  chosen._shadow.baseLon = Number(vehicle.lon);

  const missions = chosen._shadow?.missions;

  if (
    !Array.isArray(missions) ||
    missions.length !== 2 ||
    missions.some(m =>
      !expectedIds.has(Number(m.pixelOpportunitaId))
    )
  ) {
    fail('missioni fuori dal perimetro E2E');
  }

  // Persistenza effettiva nella transazione esterna.
  // ROLLBACK_ONLY evita la verifica pagamento LIVE.
  const result = await lockAndPersist(
    client,
    chosen,
    snapshot,
    'ROLLBACK_ONLY',
    nowMs
  );

  return {
    ...result,
    modalita: 'E2E_ROLLBACK',
    offerte: 1,
    persistita: false,
    cicliValutati: selezione.cicliValutati,
    contestiPixel: snapshot.contexts.length,
    missioniCandidate: snapshot.missioni.length,
    veicoliCandidati: snapshot.vehicles.length,
    opportunitaE2E: opportunityIds.map(Number)
  };
}

export async function collaudaPixelFirstFisicoInTransazione({
  client,
  now = Date.now(),
  opportunityIds
} = {}) {
  if (!client || typeof client.query !== 'function') {
    fail('client PostgreSQL mancante');
  }

  if (
    !Array.isArray(opportunityIds) ||
    !opportunityIds.length ||
    opportunityIds.length > limits.opportunita ||
    opportunityIds.some(id => !positive(id)) ||
    new Set(opportunityIds.map(Number)).size !== opportunityIds.length
  ) {
    fail('opportunityIds non validi');
  }

  const nowMs = millis(now);
  if (!Number.isFinite(nowMs)) fail('timestamp invalido');

  // 1. SNAPSHOT PIXEL
  const snapshot = await candidates(
    client,
    nowMs,
    opportunityIds.map(Number)
  );

  if (!snapshot.contexts.length) {
    return {
      modalita: 'E2E_PHYSICAL_V2_ROLLBACK',
      fase: 'PIXEL',
      offerte: 0,
      motivo: 'nessun contesto PIXEL'
    };
  }

  // 2. GENERAZIONE CANDIDATI FISICI
  const fisiche = await preparaCandidatiFisiciMultimissione({
    client,
    snapshot,
    maxTentativi: 2000
  });

  if (
    fisiche.parziale ||
    fisiche.diagnostica?.completo !== true
  ) {
    fail('generazione fisica incompleta');
  }

  if (!fisiche.candidati.length) {
    return {
      modalita: 'E2E_PHYSICAL_V2_ROLLBACK',
      fase: 'CANDIDATI_FISICI',
      offerte: 0,
      contesti: snapshot.contexts.length,
      missioniCandidate: snapshot.missioni.length,
      diagnosticaFisica: fisiche.diagnostica,
      motivo: 'nessun candidato fisico'
    };
  }

  // 3. VEICOLI UNICI
  const veicoliUnici = new Map();

  for (const v of snapshot.vehicles) {
    const id = Number(v.id);
    const previous = veicoliUnici.get(id);

    if (
      previous &&
      (
        !samePoint(previous, v) ||
        Number(previous.euro_km) !== Number(v.euro_km) ||
        Number(previous.posti_totali) !== Number(v.posti_totali)
      )
    ) {
      fail('configurazioni veicolo divergenti');
    }

    if (!previous) veicoliUnici.set(id, v);
  }

  // 4. SELEZIONE CICLO FISICO
  const costi = {
    costoAttesaOraEuro: Number(
      process.env.POPBUS_PIXEL_COSTO_ATTESA_ORA_EURO ?? 0
    ),
    altriCostiEuro: Number(
      process.env.POPBUS_PIXEL_ALTRI_COSTI_EURO ?? 0
    ),
    margineMinimoEuro: Number(
      process.env.POPBUS_PIXEL_MARGINE_MINIMO_EURO ?? 0
    )
  };

  const selezione = await selezionaCicliFisiciShadow({
    contrattoRoutingFisicoV2: true,

    candidati: fisiche.candidati,

    vehicles: [...veicoliUnici.values()].map(v => ({
      ...v,
      euroKm: Number(v.euro_km)
    })),

    now: nowMs,
    movement,

    isAvailable: async (v, start, end) =>
      snapshot.vehicles.some(d =>
        Number(d.id) === Number(v.id) &&
        samePoint(d, v) &&
        verificaTurnoVeicolo(d, start, end)
      ),

    hasConflicts: async (v, start, end) =>
      conflicts(client, v.id, start, end),

    validateSingle: async a => {
      const ids = a.requests.map(r => Number(r.id));
      return new Set(ids).size === ids.length &&
        arComplete(ids, snapshot.registro);
    },

    validatePair: async (a, b) => {
      const ids = [
        ...a.requests,
        ...b.requests
      ].map(r => Number(r.id));

      return new Set(ids).size === ids.length &&
        arComplete(ids, snapshot.registro);
    },

    ...costi
  });

  if (!selezione.migliorCiclo) {
    return {
      modalita: 'E2E_PHYSICAL_V2_ROLLBACK',
      fase: 'SELEZIONE_FISICA',
      offerte: 0,
      candidatiFisici: fisiche.candidati.length,
      diagnosticaFisica: fisiche.diagnostica,
      diagnosticaSelezione: selezione.diagnostica,
      diagnosticaEconomica: selezione.diagnosticaEconomica,
      motivo: 'nessun ciclo fisico economicamente ammissibile'
    };
  }

  const ciclo = selezione.migliorCiclo;

  // 5. CONTROLLO PERIMETRO OPPORTUNITA
  const expectedIds = new Set(opportunityIds.map(Number));

  if (
    ciclo.missioni.length < 1 ||
    ciclo.missioni.length > 2 ||
    ciclo.missioni.some(m =>
      !expectedIds.has(Number(m.pixelOpportunitaId))
    )
  ) {
    fail('ciclo fuori dal perimetro E2E');
  }

  // 6. RIVALIDAZIONE E SIMULAZIONE PERSISTENZA V2
  // Stessa transazione del chiamante.
  // Nessun COMMIT: il chiamante deve eseguire ROLLBACK.
  const testPersistenza =
    await persistiCicloFisicoPerCollaudoInTransazioneV2({
      client,
      ciclo,
      now: nowMs
    });

  return {
    modalita: 'E2E_PHYSICAL_V2_ROLLBACK',
    fase: 'PERSISTENZA_SIMULATA',
    offerte: 0,

    contesti: snapshot.contexts.length,
    missioniCandidate: snapshot.missioni.length,
    veicoliCandidati: veicoliUnici.size,

    candidatiFisici: fisiche.candidati.length,

    ciclo: {
      vehicleId: ciclo.vehicleId,
      opportunita: ciclo.missioni.map(
        m => Number(m.pixelOpportunitaId)
      ),
      richiestaIds: ciclo.richiestaIds,
      numeroMissioni: ciclo.missioni.length,
      numeroRichieste: ciclo.numeroRichieste,
      economia: ciclo.economia
    },

    diagnosticaFisica: fisiche.diagnostica,
    diagnosticaSelezione: selezione.diagnostica,
    diagnosticaEconomica: selezione.diagnosticaEconomica,

    testPersistenza,

    dbWritesTentate: testPersistenza.dbWritesTentate,
    persistita: false,
    attivabile: false,
    rollbackRichiesto: true
  };
}

