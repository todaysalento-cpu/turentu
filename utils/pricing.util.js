import { maggioraTotalePerRiempimento } from './maggiorazione-riempimento.js';

import { pool } from '../db/db.js';

const TARIFF_DEFAULT = {
    euro_km: 0.50,
    prezzo_passeggero: 1.00
};

const PREZZO_MINIMO = 0.50;
// Commissione sul prezzo finale incassato dal cliente.
const COMMISSIONE_TURENTU = 0.15;

// Arrotondamento al centesimo superiore: il netto dell'autista
// non deve risultare inferiore al prezzo base calcolato.
const arrotondaEuroSuperiore = (value) =>
    Math.ceil(value * 100 - 1e-9) / 100;

const CLASSI_CONFIG = {
    EXPRESS: {
        soglia: 0.40,
        minIndice: 0.0,
        maxIndice: 99.0
    },
    STANDARD: {
        soglia: 0.60,
        minIndice: 0.0,
        maxIndice: 0.15
    },
    STANDARD_ALTA: {
        soglia: 0.60,
        minIndice: 0.0,
        maxIndice: 0.15
    },
    STANDARD_MEDIA: {
        soglia: 0.60,
        minIndice: 0.0,
        maxIndice: 0.15
    },
    STANDARD_BASSA: {
        soglia: 0.60,
        minIndice: 0.0,
        maxIndice: 0.15
    },
    SAVER: {
        soglia: 0.70,
        minIndice: 0.0,
        maxIndice: 0.07
    }
};

const CALCOLA_INDICE = (euro_km, posti) =>
    euro_km / Math.max(1, posti);

const arrotondaEuro = (value) =>
    Math.round((value + Number.EPSILON) * 100) / 100;

function numeroFinito(value, fallback = null) {
    if (
        value === null ||
        value === undefined ||
        value === ''
    ) {
        return fallback;
    }

    const n = Number(value);

    return Number.isFinite(n) ? n : fallback;
}

function kmNonNegativi(value, fallback = 0) {
    const n = numeroFinito(value, fallback);

    return n !== null && n >= 0 ? n : fallback;
}

function risolviKm(esplicito, daCorsa) {
    return kmNonNegativi(
        esplicito ?? daCorsa,
        0
    );
}

function normalizzaClasse(classe) {
    const raw = String(classe || 'STANDARD').trim().toUpperCase();
    const key = raw.endsWith('_V2') ? raw.slice(0, -3) : raw;
    // Le classi STANDARD_ALTA / MEDIA / BASSA restano distinte.
    return Object.hasOwn(CLASSI_CONFIG, key) ? key : 'STANDARD';
}

function dettagliDefault() {
    return {
        costoMissione: null,
        costoCommercialeMissione: null,
        postiTotaliMissione: null,
        prezzoUnitario: null,
        prezzoUnitarioCommerciale: null,
        veicoloRiferimentoId: null,
        tariffaKm: null,
        kmComplessiviOperativi: null,
        sogliaPercentuale: null,
        indiceEfficienza: null,
        veicoliIdonei: 0,
        veicoliCapienti: 0,
        criterioSelezione: null,
        avvisoCapienza: null,
        prezzoBase: null,
        commissionePercentuale: null,
        commissioneImporto: null,
        compensoAutista: null,
        prezzoCommerciale: null
    };
}


/**
 * Modello A: ripartizione deterministica in centesimi.
 * snapshot: { costoCommercialeMissione, kmPrimaPrenotazione,
 *   prenotazioni: [{ id, km, posti }] }
 * Ogni passeggero pesa km/kmPrimaPrenotazione; il fattore comune si semplifica.
 * Non modifica DB o Stripe e non ricalcola il costo della missione.
 */
export function ripartisciCondivisaModelloA(snapshot) {
    const costo = Number(snapshot?.costoCommercialeMissione);
    // Stessa precisione di prenotazioni.km_utente (NUMERIC a 2 decimali).
    // Il preventivo deve usare gli stessi km che saranno salvati nel DB.
    const kmPrimaInput = Number(snapshot?.kmPrimaPrenotazione);
    const kmPrima = Math.round((kmPrimaInput + Number.EPSILON) * 100) / 100;
    const righe = snapshot?.prenotazioni;
    if (!Number.isFinite(costo) || costo <= 0 ||
        !Number.isFinite(kmPrima) || kmPrima <= 0 ||
        !Array.isArray(righe) || righe.length === 0) {
        throw new Error('Snapshot Modello A incompleto');
    }
    const items = righe.map((r, index) => {
        const kmInput = Number(r.km), posti = Number(r.posti);
        if (!Number.isFinite(kmInput) || kmInput <= 0 || !Number.isInteger(posti) || posti <= 0) {
            throw new Error(`Prenotazione Modello A non valida: ${index}`);
        }
        // Normalizzazione prima del peso: PostgreSQL persiste km_utente
        // a due decimali. Senza questa regola, ricerca e accettazione
        // possono attribuire il centesimo residuo a prenotazioni diverse.
        const km = Math.round((kmInput + Number.EPSILON) * 100) / 100;
        if (km <= 0) {
            throw new Error(`Prenotazione Modello A non valida: ${index}`);
        }
        return { id: r.id, km, posti, quotaPercentuale: km / kmPrima,
            pesoRipartizione: km * posti, index };
    });
    const totalePesi = items.reduce((s, r) => s + r.pesoRipartizione, 0);
    const centesimi = Math.round(costo * 100);
    const raw = items.map(r => centesimi * r.pesoRipartizione / totalePesi);
    const interi = raw.map(Math.floor);
    let residuo = centesimi - interi.reduce((s, n) => s + n, 0);
    const ordine = items.map((r, i) => i).sort((a,b) =>
        (raw[b] - interi[b]) - (raw[a] - interi[a]) || a-b);
    for (let k=0; k<residuo; k++) interi[ordine[k]]++;
    return {
        costoCommercialeMissione: centesimi / 100,
        kmPrimaPrenotazione: kmPrima,
        prenotazioni: items.map((r,i) => ({
            id: r.id, km: r.km, posti: r.posti,
            quotaPercentuale: r.quotaPercentuale,
            pesoRipartizione: r.pesoRipartizione,
            prezzoTotale: interi[i]/100,
            prezzoMedioPasseggero: interi[i]/100/r.posti
        }))
    };
}

/**
 * Recupera la tariffa di un singolo veicolo.
 *
 * Mantiene il fallback storico per non interrompere
 * le corse private già gestite dal sistema.
 */
export async function getTariffe(veicolo_id, soloStandard = false) {
    try {
        const { rows } = await pool.query(
            `
            SELECT
                t.euro_km,
                t.prezzo_passeggero,
                v.posti_totali,
                v.maggiorazione_riempimento_percentuale
            FROM tariffe t
            JOIN veicolo v ON v.id = t.veicolo_id
            WHERE t.veicolo_id = $1
              AND t.euro_km > 0
              AND (NOT $2::boolean OR t.tipo = 'standard')
            ORDER BY
                (t.tipo = 'standard') DESC
            LIMIT 1
            `,
            [veicolo_id, soloStandard]
        );

        if (rows[0]) {
            return {
                euro_km: Number(rows[0].euro_km),
                posti_totali: Number(rows[0].posti_totali),
                maggiorazione_riempimento_percentuale: Number(rows[0].maggiorazione_riempimento_percentuale),
                prezzo_passeggero: Number(
                    rows[0].prezzo_passeggero
                )
            };
        }

        return { ...TARIFF_DEFAULT };

    } catch (err) {
        console.error(
            `⚠ [PRICING] Errore DB per veicolo ${veicolo_id}:`,
            err
        );

        return { ...TARIFF_DEFAULT };
    }
}

/**
 * Recupera i veicoli del pool con tariffa valida.
 *
 * La preferenza per la tariffa standard è coerente
 * con la logica precedente.
 */
async function getDettaglioPool(veicoli_ids) {
    if (
        !Array.isArray(veicoli_ids) ||
        veicoli_ids.length === 0
    ) {
        return [];
    }

    const ids = [
        ...new Set(
            veicoli_ids
                .map(Number)
                .filter(
                    id =>
                        Number.isInteger(id) &&
                        id > 0
                )
        )
    ];

    if (ids.length === 0) {
        return [];
    }

    try {
        const { rows } = await pool.query(
            `
            SELECT DISTINCT ON (t.veicolo_id)
                t.veicolo_id,
                t.euro_km,
                v.posti_totali AS posti,
                v.maggiorazione_riempimento_percentuale
            FROM tariffe t
            JOIN veicolo v
                ON t.veicolo_id = v.id
            WHERE t.veicolo_id = ANY($1::int[])
              AND t.euro_km > 0
              AND v.posti_totali > 0
            ORDER BY
                t.veicolo_id,
                (t.tipo = 'standard') DESC,
                t.euro_km ASC
            `,
            [ids]
        );

        return rows.map(r => {
            const euro_km = Number(r.euro_km);
            const posti = Number(r.posti);

            return {
                id: Number(r.veicolo_id),
                euro_km,
                posti,
                maggiorazione: Number(r.maggiorazione_riempimento_percentuale),
                indice: CALCOLA_INDICE(
                    euro_km,
                    posti
                )
            };
        }).filter(v =>
            Number.isFinite(v.euro_km) &&
            v.euro_km > 0 &&
            Number.isInteger(v.posti) &&
            v.posti > 0
        );

    } catch (err) {
        console.error(
            '❌ [POOL] Errore query pool:',
            err
        );

        return [];
    }
}

// Search-only, server-owned selection. Never accept a client vehicle override.
const POOL_SELECTION = Symbol('pool_selection');
const CLASS_ORDER = ['SAVER','STANDARD','EXPRESS'];
const DEFAULT_TARGET_CAPS=Object.freeze({SAVER:27,STANDARD:8,EXPRESS:4});
let lastInvalidCaps=null;
export function getPopbusTargetCaps(env=process.env){
    const values=Object.fromEntries(CLASS_ORDER.map(c=>[c,env['POPBUS_'+c+'_MAX_TARGET']==null||env['POPBUS_'+c+'_MAX_TARGET']===''?DEFAULT_TARGET_CAPS[c]:Number(env['POPBUS_'+c+'_MAX_TARGET'])]));
    if(Object.values(values).every(v=>Number.isSafeInteger(v)&&v>=1&&v<=1000)&&values.SAVER>values.STANDARD&&values.STANDARD>values.EXPRESS){
        return values;
    }
    const key=JSON.stringify(values);
    if(lastInvalidCaps!==key){console.warn('[POPBUS] INVALID_TARGET_CAPS_USING_DEFAULTS');lastInvalidCaps=key;}
    return {...DEFAULT_TARGET_CAPS};
}
function configForClass(classe){
    const base=CLASSI_CONFIG[classe]??CLASSI_CONFIG.STANDARD;
    const c=classe==='SAVER'||classe==='EXPRESS'?classe:'STANDARD';
    return {...base,physicalRate:c==='SAVER'?0.90:base.soglia,maxTarget:getPopbusTargetCaps()[c]};
}
const physicalThresholds = corsa => corsa?.missioni_pool !== undefined && corsa?.evento_id == null && !corsa?.direttrice_id;
const displayFare = v => Math.max(1, Math.ceil(v.lordo));
const candidateOrder = (a,b) => displayFare(a)-displayFare(b) || a.target-b.target || a.lordo-b.lordo || a.costo-b.costo || a.id-b.id;
const eligibleClass = (pool, config) => pool.filter(v=>v.euro_km>0 && v.indice>=config.minIndice && v.indice<=config.maxIndice);

function poolCandidates(poolFiltrato,config,corsa,postiUtente,kmUtente,avvicinamento,riposizionamento){
    const byVehicle=corsa?.missioni_pool;
    const perVehicle=byVehicle!==undefined;
    return poolFiltrato.filter(v=>v.posti>=postiUtente).flatMap(v=>{
        const m=perVehicle?byVehicle?.[v.id]:{km_avvicinamento:avvicinamento,km_riposizionamento:riposizionamento};
        if(!m||!Number.isFinite(m.km_avvicinamento)||m.km_avvicinamento<0||
           !Number.isFinite(m.km_riposizionamento)||m.km_riposizionamento<0)return [];
        const km=kmUtente+m.km_avvicinamento+m.km_riposizionamento;
        const costo=v.euro_km*km;
        if(!(km>0)||!Number.isFinite(km)||!(costo>0)||!Number.isFinite(costo))return [];
        // For each new normal ride quote, use the actual single-leg seat
        // supply. Event/legacy A/R policy remains untouched.
        const postiMissione=physicalThresholds(corsa)?v.posti:v.posti*2;
        const cap=physicalThresholds(corsa)?config.maxTarget:v.posti;
        const rate=physicalThresholds(corsa)?config.physicalRate:config.soglia;
        const target=Math.min(v.posti,cap,Math.max(1,Math.round(postiMissione*rate)));
        const unitario=perVehicle?Math.max(PREZZO_MINIMO,arrotondaEuroSuperiore(costo/target)):costo/target;
        const lordo=arrotondaEuroSuperiore(unitario*postiUtente/(1-COMMISSIONE_TURENTU));
        return [{...v,km,costo,target,unitario,lordo,postiMissione}];
    });
}

// Pick a genuine ladder instead of three independently duplicated results.
// Sorted candidate lists minimise passenger fares for the best feasible
// three-class combination; if impossible return the largest real subset.
export function selezionaClassiPopbus(candidati){
    const lists=CLASS_ORDER.map(c=>[...(candidati[c]??[])].sort(candidateOrder));
    const [saver,standard,express]=lists;
    const compat=(a,b)=>a.target>b.target && displayFare(a)<=displayFare(b);
    const expressForStandard=new Map(standard.map(s=>[s,express.find(e=>compat(s,e))]));
    for(const a of saver)for(const b of standard){
        if(compat(a,b)&&expressForStandard.get(b))return {SAVER:a,STANDARD:b,EXPRESS:expressForStandard.get(b)};
    }
    const pairs=[];
    for(const [i,j] of [[0,1],[0,2],[1,2]]){
        for(const a of lists[i]){
            const b=lists[j].find(x=>compat(a,x));
            if(b){pairs.push({i,j,a,b});break;}
        }
    }
    if(pairs.length){
        pairs.sort((x,y)=>candidateOrder(x.a,y.a)||candidateOrder(x.b,y.b)||x.i-y.i||x.j-y.j);
        const {i,j,a,b}=pairs[0];return {[CLASS_ORDER[i]]:a,[CLASS_ORDER[j]]:b};
    }
    const best=lists.flatMap((l,i)=>l.length?[{i,v:l[0]}]:[]).sort((a,b)=>candidateOrder(a.v,b.v)||a.i-b.i)[0];
    return best?{[CLASS_ORDER[best.i]]:best.v}:{};
}

export async function calcolaPrezziClassiPopbus(corsa,postiRichiesti,kmUtente,kmAvvicinamento=0,kmRiposizionamento=0){
    const posti=Number(postiRichiesti||1),km=Number(kmUtente);
    if(!Number.isSafeInteger(posti)||posti<1||!Number.isFinite(km)||km<=0)return {};
    const quote=(slot,classe)=>calcolaPrezzo(slot,posti,'pop-bus',km,km,0,classe,kmAvvicinamento,kmRiposizionamento);
    if(!physicalThresholds(corsa))return Object.fromEntries(await Promise.all(CLASS_ORDER.map(async c=>[c,await quote(corsa,c)])));
    const poolData=await getDettaglioPool(corsa.veicoli_pool_ids);
    const candidati=Object.fromEntries(CLASS_ORDER.map(c=>{
        const config=configForClass(c);
        return [c,poolCandidates(eligibleClass(poolData,config),config,corsa,posti,km,0,0)];
    }));
    const selected=selezionaClassiPopbus(candidati);
    return Object.fromEntries(await Promise.all(Object.entries(selected).map(async ([c,v])=>[c,await quote({...corsa,[POOL_SELECTION]:{poolData,veicoloId:v.id}},c)])));
}

/**
 * Calcola il prezzo di una corsa.
 *
 * Compatibilità:
 * - Mantiene la firma originale.
 * - Mantiene prezzo e targetPasseggeri.
 * - Aggiunge dettagli economici informativi.
 *
 * IMPORTANTE:
 * Il ritorno alla base fa parte del costo
 * della missione e della soglia di attivazione.
 */
export async function calcolaPrezzo(
    corsa,
    postiRichiesti,
    tipo,
    kmUtente,
    kmTotali,
    totPasseggeriCorrenti = 0,
    classe = 'STANDARD',
    kmAvvicinamento = 0,
    kmRiposizionamento = 0,
    isNuovoUtente = true
) {
    const tipoValido = [
        'privata',
        'condivisa',
        'popbus',
        'pop-bus'
    ].includes(tipo)
        ? tipo
        : 'standard';

    const postiUtente = Number(postiRichiesti || 1);
    if (!Number.isInteger(postiUtente) || postiUtente <= 0) {
        console.warn('[PRICING] Numero posti non valido:', postiRichiesti);
        return null;
    }

    const classeKey = normalizzaClasse(classe);

    const avvicinamento = risolviKm(
        kmAvvicinamento,
        corsa?.km_avvicinamento
    );

    const riposizionamento = risolviKm(
        kmRiposizionamento,
        corsa?.km_riposizionamento
    );

    const safeKmUtente = Math.abs(
        numeroFinito(kmUtente, 0)
    );

    // Il costo operativo comprende sempre:
    // tratta + avvicinamento + ritorno alla base.
    //
    // kmTotali è mantenuto nella firma per
    // compatibilità con i chiamanti esistenti.
    const kmComplessiviOperativi =
        safeKmUtente +
        avvicinamento +
        riposizionamento;

    let prezzoCalcolato = null;
    let tariffaPrivata;
    let targetPasseggeri = 1;

    const dettagli = dettagliDefault();

    dettagli.kmComplessiviOperativi =
        kmComplessiviOperativi;

    console.log(
        `🧮 [PRICING START] ` +
        `Tipo=${tipoValido} | ` +
        `Posti=${postiUtente} | ` +
        `Classe=${classeKey} | ` +
        `Km utente=${safeKmUtente} | ` +
        `Km operativi=${kmComplessiviOperativi}`
    );

    try {
        switch (tipoValido) {

            // ---------------------------------
            // 1. CORSA PRIVATA
            // ---------------------------------
            case 'privata':
            case 'standard': {
                const info = corsa?.veicolo_id
                    ? await getTariffe(
                        corsa.veicolo_id
                    )
                    : TARIFF_DEFAULT;

                const nuovoPreventivoPrivato = tipoValido === 'privata' && isNuovoUtente;
                if (nuovoPreventivoPrivato) tariffaPrivata = info;

                prezzoCalcolato = info.euro_km * kmComplessiviOperativi;
                // La chiusura delle vecchie private prive di prezzo concordato usa il calcolo storico.
                if (!nuovoPreventivoPrivato) prezzoCalcolato *= postiUtente;

                console.log(
                    `🚗 [PRICING PRIVATA] ` +
                    `Prezzo=${prezzoCalcolato}`
                );

                break;
            }

            // ---------------------------------
            // 2. CORSA CONDIVISA
            // ---------------------------------
            case 'condivisa': {
                // Modello A esplicito: richiede snapshot completo e persistito
                // dal flusso prenotazioni; non modifica il vecchio percorso.
                if (corsa?.modelloA) {
                    try {
                        const ripartizione = ripartisciCondivisaModelloA(corsa.modelloA);
                        const id = corsa.modelloA.prenotazioneCorrenteId;
                        const riga = ripartizione.prenotazioni.find(r =>
                            String(r.id) === String(id));
                        if (!riga || id === undefined || id === null) {
                            throw new Error('prenotazioneCorrenteId non presente nello snapshot');
                        }
                        const prezzoFinale = riga.prezzoTotale;
                        const commissioneImporto = arrotondaEuro(prezzoFinale * COMMISSIONE_TURENTU);
                        return {
                            prezzo: prezzoFinale,
                            targetPasseggeri: 1,
                            ...dettagli,
                            costoCommercialeMissione: ripartizione.costoCommercialeMissione,
                            prezzoCommerciale: prezzoFinale,
                            commissionePercentuale: COMMISSIONE_TURENTU * 100,
                            commissioneImporto,
                            compensoAutista: arrotondaEuro(prezzoFinale - commissioneImporto),
                            ripartizioneModelloA: ripartizione
                        };
                    } catch (error) {
                        console.error('[MODELLO A] Snapshot non valido:', error);
                        return null;
                    }
                }

                const info = corsa?.veicolo_id
                    ? await getTariffe(
                        corsa.veicolo_id
                    )
                    : null;

                if (!info) {
                    return null;
                }

                const gia = Math.max(
                    0,
                    Number(
                        totPasseggeriCorrenti
                    ) || 0
                );

                const totale =
                    gia + postiUtente;

                const primo = Math.max(
                    1,
                    Number(
                        corsa.primo_posto
                    ) || 1
                );

                prezzoCalcolato = (
                    (
                        info.euro_km *
                        kmComplessiviOperativi
                    ) +
                    (
                        Math.max(
                            0,
                            totale - primo
                        ) *
                        info.prezzo_passeggero
                    )
                ) / totale * postiUtente;

                console.log(
                    `🚐 [PRICING CONDIVISA] ` +
                    `Passeggeri esistenti=${gia} | ` +
                    `Totale=${totale} | ` +
                    `Prezzo=${prezzoCalcolato}`
                );

                break;
            }

            // ---------------------------------
            // 3. POPBUS V2
            // ---------------------------------
            case 'popbus':
            case 'pop-bus': {

                console.log(
                    '\n========== 🚌 POPBUS PRICING V2 MULTI-VEICOLO =========='
                );
                if (safeKmUtente <= 0 && kmComplessiviOperativi <= 0) {
                    console.warn('[POPBUS] Distanza operativa non valida');
                    prezzoCalcolato = null;
                    break;
                }

                let poolIds = Array.isArray(
                    corsa?.veicoli_pool_ids
                )
                    ? corsa.veicoli_pool_ids
                    : [];

                let classeEfficace =
                    classeKey;

                // Se la direttrice è già presente,
                // recuperiamo classe e veicolo.
                if (corsa?.direttrice_id) {
                    const { rows: dirRows } =
                        await pool.query(
                            `
                            SELECT
                                tipo_servizio,
                                veicolo_id
                            FROM direttrici_virtuali
                            WHERE id = $1
                            `,
                            [corsa.direttrice_id]
                        );

                    if (dirRows.length > 0) {
                        const dir = dirRows[0];

                        if (dir.tipo_servizio) {
                            classeEfficace =
                                normalizzaClasse(
                                    dir.tipo_servizio
                                );
                        }

                        if (
                            poolIds.length === 0 &&
                            dir.veicolo_id
                        ) {
                            poolIds = [
                                dir.veicolo_id
                            ];
                        }
                    }
                }

                console.log(
                    '[POPBUS] Classe:',
                    classeEfficace
                );

                console.log(
                    '[POPBUS] Veicoli pool:',
                    poolIds
                );

                const selected = corsa?.[POOL_SELECTION];
                const poolData = selected?.poolData ?? await getDettaglioPool(poolIds);

                if (poolData.length === 0) {
                    console.warn(
                        '[POPBUS] Nessun veicolo con tariffa valida'
                    );

                    prezzoCalcolato = null;
                    break;
                }

                const config = configForClass(classeEfficace);

                // L'indice filtra l'idoneità commerciale della classe.
                // La capienza è invece fisica: mai moltiplicarla per due.
                const poolFiltrato = eligibleClass(poolData,config);
                dettagli.veicoliIdonei = poolFiltrato.length;
                const perVehicle=corsa?.missioni_pool!==undefined;
                const poolCapiente=poolCandidates(poolFiltrato,config,corsa,postiUtente,safeKmUtente,avvicinamento,riposizionamento);
                if (perVehicle) dettagli.veicoliPoolValidi = poolCapiente.map(v => v.id);
                dettagli.veicoliCapienti = poolCapiente.length;
                dettagli.maggiorazioneMassimaPool = Math.max(0, ...poolCapiente.map(v => v.maggiorazione || 0));

                if (!poolCapiente.length) {
                    console.warn('[POPBUS] Nessun mezzo capiente per la richiesta', {
                        classe: classeEfficace,
                        postiRichiesti: postiUtente,
                        veicoliIdonei: poolFiltrato.length
                    });
                    prezzoCalcolato = null;
                    break;
                }

                // Select the cheapest purchasable quote, not the cheapest vehicle
                // mission alone. At equal displayed price prefer the lower
                // activation threshold, then the lower precise quote/cost.
                // This is a reference for demand; it never assigns a vehicle.
                const mezzo = selected ? poolCapiente.find(v=>v.id===selected.veicoloId)
                    : [...poolCapiente].sort((a,b)=>perVehicle?candidateOrder(a,b):a.costo-b.costo||a.indice-b.indice||a.id-b.id)[0];
                if(!mezzo)return null;
                dettagli.criterioSelezione = perVehicle ? 'minor_prezzo_passeggero_con_copertura_missione' : 'minor_costo_missione_tra_veicoli_capienti';
                dettagli.kmComplessiviOperativi = mezzo.km;
                dettagli.avvisoCapienza =
                    'Capienza verificata sulla singola richiesta; disponibilita, percorso e assegnazione verificati dal matching.';

                const breakEvenTotale =
                    mezzo.costo;

                // Modello commerciale A/R:
                // posti del veicolo moltiplicati
                // per due e soglia della classe.
                const postiTotaliMissione = mezzo.postiMissione;

                const targetTeorico = Math.max(
                    1,
                    Math.round(postiTotaliMissione * (physicalThresholds(corsa)?config.physicalRate:config.soglia))
                );

                // Il target economico non può eccedere i posti fisici
                // per una formazione sulla stessa tratta/segmento.
                // Se le tratte non si sovrappongono, il matching potrà
                // sfruttare il ricambio dei posti sui singoli segmenti.
                targetPasseggeri = mezzo.target;

                const prezzoUnitario = mezzo.unitario;

                prezzoCalcolato =
                    prezzoUnitario *
                    postiUtente;

                // Dati informativi aggiuntivi
                dettagli.costoMissione =
                    arrotondaEuro(
                        breakEvenTotale
                    );

                dettagli.postiTotaliMissione =
                    postiTotaliMissione;

                dettagli.prezzoUnitario =
                    arrotondaEuro(
                        prezzoUnitario
                    );

                dettagli.veicoloRiferimentoId =
                    mezzo.id;

                dettagli.tariffaKm =
                    mezzo.euro_km;

                dettagli.sogliaPercentuale = physicalThresholds(corsa)?config.physicalRate:config.soglia;
                if(physicalThresholds(corsa))dettagli.sogliaMassimaClasse=config.maxTarget;

                dettagli.indiceEfficienza =
                    mezzo.indice;

                console.log(
                    '[POPBUS] Riepilogo:',
                    {
                        classe: classeEfficace,
                        veicolo_id: mezzo.id,
                        tariffa_km:
                            mezzo.euro_km,
                        indice:
                            mezzo.indice,
                        km_operativi:
                            mezzo.km,
                        costo_missione:
                            breakEvenTotale,
                        posti_totali_missione:
                            postiTotaliMissione,
                        soglia:
                            dettagli.sogliaPercentuale,
                        target_passeggeri:
                            targetPasseggeri,
                        target_teorico_ar: targetTeorico,
                        posti_fisici_veicolo: mezzo.posti,
                        veicoli_capienti: poolCapiente.length,
                        prezzo_unitario:
                            prezzoUnitario,
                        posti_richiesti:
                            postiUtente,
                        prezzo_totale:
                            prezzoCalcolato
                    }
                );

                console.log(
                    '========================================\n'
                );

                break;
            }

            // ---------------------------------
            // 4. FALLBACK
            // ---------------------------------
            default: {
                prezzoCalcolato =
                    0.50 *
                    kmComplessiviOperativi *
                    postiUtente;

                console.warn(
                    '[PRICING DEFAULT] Tipo non riconosciuto'
                );

                break;
            }
        }

    } catch (err) {
        console.error(
            '❌ [PRICING ERROR]',
            err
        );

        prezzoCalcolato = null;
    }

    if (
        prezzoCalcolato === null ||
        !Number.isFinite(
            prezzoCalcolato
        ) ||
        prezzoCalcolato < 0
    ) {
        return null;
    }

    // Il prezzo calcolato dai singoli rami e' il compenso base.
    // La commissione e' trattenuta sul prezzo finale, non aggiunta
    // con una semplice moltiplicazione per 1.15.
    const prezzoBase = Math.max(PREZZO_MINIMO, arrotondaEuro(prezzoCalcolato));
    const commerciale = arrotondaEuroSuperiore(prezzoBase / (1 - COMMISSIONE_TURENTU));
    const finale = tariffaPrivata
        ? maggioraTotalePerRiempimento(commerciale, tariffaPrivata.maggiorazione_riempimento_percentuale,
            postiUtente, tariffaPrivata.posti_totali)
        : commerciale;
    if (tariffaPrivata?.maggiorazione_riempimento_percentuale > 0) {
        dettagli.prezzoRiempimentoConcordato = true;
        const standard = await getTariffe(corsa.veicolo_id, true);
        if (standard.maggiorazione_riempimento_percentuale > 0) {
            const base = arrotondaEuroSuperiore(
                arrotondaEuro(kmComplessiviOperativi * standard.euro_km) / (1 - COMMISSIONE_TURENTU)
            );
            if (base > 0) {
                dettagli.baseCondivisaRiempimento = base;
                dettagli.percentualeCondivisaRiempimento = standard.maggiorazione_riempimento_percentuale;
                dettagli.prezzoPrimaCondivisa = maggioraTotalePerRiempimento(
                    base, standard.maggiorazione_riempimento_percentuale, postiUtente, standard.posti_totali
                );
            }
        }
    }
    const commissioneImporto = arrotondaEuro(
        finale * COMMISSIONE_TURENTU
    );
    const compensoAutista = arrotondaEuro(
        finale - commissioneImporto
    );

    dettagli.prezzoBase = prezzoBase;
    dettagli.commissionePercentuale = COMMISSIONE_TURENTU * 100;
    dettagli.commissioneImporto = commissioneImporto;
    dettagli.compensoAutista = compensoAutista;
    dettagli.prezzoCommerciale = finale;

    // Campi POPBUS: i valori storici restano basi pre-commissione.
    if (dettagli.costoMissione !== null) {
        dettagli.costoCommercialeMissione = arrotondaEuroSuperiore(
            dettagli.costoMissione / (1 - COMMISSIONE_TURENTU)
        );
    }
    if (dettagli.prezzoUnitario !== null) {
        dettagli.prezzoUnitarioCommerciale = arrotondaEuroSuperiore(
            dettagli.prezzoUnitario / (1 - COMMISSIONE_TURENTU)
        );
    }

    console.log(
        `✅ [PRICING FINALE] ` +
        `Tipo=${tipoValido} | ` +
        `Classe=${classeKey} | ` +
        `Prezzo=${finale} € | ` +
        `Target=${targetPasseggeri}`
    );

    return {
        // Campi storici: invariati
        prezzo: finale,
        targetPasseggeri,

        // Nuovi campi informativi
        ...dettagli
    };
}
