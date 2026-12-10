
import { createHash } from 'node:crypto';

const PROVINCIA_V1 = 'LE';
const PREFISSO_ISTAT_LECCE = '075';

const STATI_APPUNTAMENTO = new Set([
    'DA_VERIFICARE',
    'CANDIDATO',
    'APPROVATO',
    'IMPORTATO',
    'MODIFICATO',
    'NON_PIU_PRESENTE',
    'SCARTATO'
]);

// Gli stati protetti non possono essere modificati dall'estrattore.
const STATI_PROTETTI = new Set([
    'APPROVATO',
    'IMPORTATO',
    'MODIFICATO',
    'SCARTATO'
]);

const STATI_RASSEGNA = new Set([
    'ATTIVA',
    'DA_VERIFICARE',
    'ARCHIVIATA',
    'SOSPESA'
]);

const TIPI_FONTE = new Set([
    'HTML',
    'PDF',
    'IMMAGINE',
    'SOCIAL',
    'ALTRO'
]);

function errore(messaggio, code) {
    const error = new Error(messaggio);
    error.code = code;
    return error;
}

/**
 * Gli input pubblici devono essere oggetti semplici.
 * Rifiuta null, array e oggetti con prototipi non ordinari.
 */
function validaInputOggetto(input, campo = 'input') {
    if (
        input === null ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        (
            Object.getPrototypeOf(input) !== Object.prototype &&
            Object.getPrototypeOf(input) !== null
        )
    ) {
        throw errore(`${campo} deve essere un oggetto valido`, 'INVALID_INPUT');
    }

    return input;
}

function testoObbligatorio(valore, campo, massimo = 2000) {
    if (
        typeof valore !== 'string' ||
        !valore.trim() ||
        valore.trim().length > massimo
    ) {
        throw errore(`Campo obbligatorio non valido: ${campo}`, 'INVALID_INPUT');
    }

    return valore.trim();
}

/**
 * I campi facoltativi:
 * - null, undefined e stringa vuota diventano null;
 * - una stringa valorizzata viene ripulita;
 * - valori di tipo diverso vengono rifiutati.
 */
function testoFacoltativo(valore, campo, massimo = 2000) {
    if (valore == null || valore === '') {
        return null;
    }

    if (typeof valore !== 'string') {
        throw errore(`Campo facoltativo non valido: ${campo}`, 'INVALID_INPUT');
    }

    const testo = valore.trim();

    if (!testo) {
        return null;
    }

    if (testo.length > massimo) {
        throw errore(`Campo troppo lungo: ${campo}`, 'INVALID_INPUT');
    }

    return testo;
}

function validaId(valore, campo, {
    opzionale = false,
    massimo = Number.MAX_SAFE_INTEGER
} = {}) {
    if (valore == null && opzionale) {
        return null;
    }

    let numero;

    if (typeof valore === 'number') {
        numero = valore;
    } else if (
        typeof valore === 'string' &&
        /^[1-9]\d*$/.test(valore)
    ) {
        numero = Number(valore);
    } else {
        throw errore(`ID non valido: ${campo}`, 'INVALID_ID');
    }

    if (
        !Number.isSafeInteger(numero) ||
        numero <= 0 ||
        numero > massimo
    ) {
        throw errore(`ID non valido: ${campo}`, 'INVALID_ID');
    }

    return numero;
}

/**
 * Verifica che il valore sia JSON serializzabile e composto
 * esclusivamente da tipi JSON ordinari.
 *
 * Restituisce una copia normalizzata, evitando riferimenti
 * a oggetti modificabili dall'esterno.
 */
function normalizzaJson(valore, campo, {
    richiediOggetto = true
} = {}) {
    if (
        richiediOggetto &&
        (
            valore === null ||
            typeof valore !== 'object' ||
            Array.isArray(valore)
        )
    ) {
        throw errore(`${campo} deve essere un oggetto JSON`, 'INVALID_INPUT');
    }

    const visitati = new WeakSet();

    function visita(elemento, percorso) {
        if (
            elemento === null ||
            typeof elemento === 'string' ||
            typeof elemento === 'boolean'
        ) {
            return elemento;
        }

        if (typeof elemento === 'number') {
            if (!Number.isFinite(elemento)) {
                throw errore(
                    `Numero JSON non valido in ${percorso}`,
                    'INVALID_INPUT'
                );
            }

            return elemento;
        }

        if (typeof elemento !== 'object') {
            throw errore(
                `Valore non JSON in ${percorso}`,
                'INVALID_INPUT'
            );
        }

        if (visitati.has(elemento)) {
            throw errore(
                `Riferimento circolare in ${percorso}`,
                'INVALID_INPUT'
            );
        }

        visitati.add(elemento);

        let risultato;

        if (Array.isArray(elemento)) {
            risultato = elemento.map((voce, indice) => {
                if (voce === undefined) {
                    throw errore(
                        `Valore undefined in ${percorso}[${indice}]`,
                        'INVALID_INPUT'
                    );
                }

                return visita(voce, `${percorso}[${indice}]`);
            });
        } else {
            const prototipo = Object.getPrototypeOf(elemento);

            if (
                prototipo !== Object.prototype &&
                prototipo !== null
            ) {
                throw errore(
                    `Oggetto non JSON in ${percorso}`,
                    'INVALID_INPUT'
                );
            }

            risultato = {};

            for (const [chiave, voce] of Object.entries(elemento)) {
                risultato[chiave] = visita(
                    voce,
                    `${percorso}.${chiave}`
                );
            }

            const chiavi = Reflect.ownKeys(elemento);

            if (chiavi.some(chiave => typeof chiave !== 'string')) {
                throw errore(
                    `Chiave non JSON in ${percorso}`,
                    'INVALID_INPUT'
                );
            }
        }

        visitati.delete(elemento);
        return risultato;
    }

    return visita(valore, campo);
}

function oggettoValido(valore, campo) {
    return normalizzaJson(valore, campo);
}

function jsonCanonico(valore) {
    if (Array.isArray(valore)) {
        return valore.map(jsonCanonico);
    }

    if (valore && typeof valore === 'object') {
        return Object.fromEntries(
            Object.keys(valore).sort().map(
                chiave => [chiave, jsonCanonico(valore[chiave])]
            )
        );
    }

    return valore;
}

function hashProgramma(contenuto) {
    return createHash('sha256')
        .update(JSON.stringify(jsonCanonico(contenuto)))
        .digest('hex');
}

function validaUrl(valore) {
    let url;

    try {
        url = new URL(testoObbligatorio(valore, 'url', 4096));
    } catch {
        throw errore('URL della fonte non valido', 'INVALID_URL');
    }

    if (!['http:', 'https:'].includes(url.protocol)) {
        throw errore('Sono ammessi solo URL HTTP e HTTPS', 'INVALID_URL');
    }

    if (!url.hostname) {
        throw errore('Dominio della fonte mancante', 'INVALID_URL');
    }

    url.hash = '';

    return url;
}

/**
 * Accetta timestamp ISO 8601 con indicazione esplicita
 * del fuso orario: Z oppure ±HH:MM.
 *
 * Rifiuta date e orari impossibili, oltre ai formati ambigui.
 */
function validaIstante(valore, campo) {
    if (valore == null || valore === '') {
        return null;
    }

    if (typeof valore !== 'string') {
        throw errore(`Data non valida: ${campo}`, 'INVALID_DATE');
    }

    const testo = valore.trim();

    const match = testo.match(
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/
    );

    if (!match) {
        throw errore(
            `Data non valida: ${campo}. Formato ISO 8601 con fuso orario richiesto`,
            'INVALID_DATE'
        );
    }

    const [
        ,
        anno,
        mese,
        giorno,
        ora,
        minuti,
        secondi,
        ,
        fuso,
        offsetOre,
        offsetMinuti
    ] = match;

    const annoN = Number(anno);
    const meseN = Number(mese);
    const giornoN = Number(giorno);
    const oraN = Number(ora);
    const minutiN = Number(minuti);
    const secondiN = Number(secondi);

    const data = new Date(Date.UTC(
        annoN,
        meseN - 1,
        giornoN
    ));

    if (
        data.getUTCFullYear() !== annoN ||
        data.getUTCMonth() !== meseN - 1 ||
        data.getUTCDate() !== giornoN ||
        oraN > 23 ||
        minutiN > 59 ||
        secondiN > 59
    ) {
        throw errore(`Data o orario inesistente: ${campo}`, 'INVALID_DATE');
    }

    if (fuso !== 'Z') {
        if (
            Number(offsetOre) > 14 ||
            Number(offsetMinuti) > 59 ||
            (
                Number(offsetOre) === 14 &&
                Number(offsetMinuti) !== 0
            )
        ) {
            throw errore(`Fuso orario non valido: ${campo}`, 'INVALID_DATE');
        }
    }

    if (!Number.isFinite(Date.parse(testo))) {
        throw errore(`Data non valida: ${campo}`, 'INVALID_DATE');
    }

    return testo;
}

function validaDataCalendario(valore, campo) {
    if (valore == null || valore === '') {
        return null;
    }

    if (
        typeof valore !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(valore)
    ) {
        throw errore(
            `Data non valida: ${campo}. Formato richiesto YYYY-MM-DD`,
            'INVALID_DATE'
        );
    }

    const timestamp = Date.parse(`${valore}T00:00:00.000Z`);

    if (
        !Number.isFinite(timestamp) ||
        new Date(timestamp).toISOString().slice(0, 10) !== valore
    ) {
        throw errore(
            `Data di calendario non valida: ${campo}`,
            'INVALID_DATE'
        );
    }

    return valore;
}

function validaParametroIntero(valore, campo, minimo) {
    let numero;

    if (typeof valore === 'number') {
        numero = valore;
    } else if (
        typeof valore === 'string' &&
        /^\d+$/.test(valore)
    ) {
        numero = Number(valore);
    } else {
        throw errore(
            `Parametro di paginazione non valido: ${campo}`,
            'INVALID_PAGINATION'
        );
    }

    if (
        !Number.isSafeInteger(numero) ||
        numero < minimo
    ) {
        throw errore(
            `Parametro di paginazione fuori intervallo: ${campo}`,
            'INVALID_PAGINATION'
        );
    }

    return numero;
}

function validaPaginazione(limit, offset, limiteMassimo) {
    const richiesto = validaParametroIntero(
        limit,
        'limit',
        1
    );

    const partenza = validaParametroIntero(
        offset,
        'offset',
        0
    );

    return {
        limit: Math.min(richiesto, limiteMassimo),
        offset: partenza
    };
}

function validaStatoRassegna(stato) {
    if (stato == null) {
        return null;
    }

    if (
        typeof stato !== 'string' ||
        !STATI_RASSEGNA.has(stato)
    ) {
        throw errore('Stato rassegna non valido', 'INVALID_STATUS');
    }

    return stato;
}

function validaStatoAppuntamento(stato) {
    if (stato == null) {
        return null;
    }

    if (
        typeof stato !== 'string' ||
        !STATI_APPUNTAMENTO.has(stato)
    ) {
        throw errore('Stato appuntamento non valido', 'INVALID_STATUS');
    }

    return stato;
}

function validaCodiceIstatLecce(valore) {
    if (valore == null) {
        return null;
    }

    if (
        typeof valore !== 'string' ||
        !/^075\d{3}$/.test(valore)
    ) {
        throw errore(
            'Codice ISTAT non valido per la Provincia di Lecce',
            'INVALID_TERRITORY'
        );
    }

    return valore;
}

function ePool(database) {
    return typeof database.connect === 'function' &&
        typeof database.release !== 'function' &&
        typeof database.totalCount === 'number';
}

async function conTransazione(database, callback) {
    const client = ePool(database)
        ? await database.connect()
        : database;

    let iniziata = false;

    try {
        await client.query('BEGIN');
        iniziata = true;

        await client.query("SET LOCAL lock_timeout = '10s'");

        const risultato = await callback(client);

        await client.query('COMMIT');
        iniziata = false;

        return risultato;
    } catch (error) {
        if (iniziata) {
            await client.query('ROLLBACK').catch(() => {});
        }

        throw error;
    } finally {
        if (client !== database) {
            client.release();
        }
    }
}

async function verificaComune(database, codiceIstat) {
    const codice = testoObbligatorio(
        codiceIstat,
        'codice_istat_comune',
        6
    );

    if (
        !/^\d{6}$/.test(codice) ||
        !codice.startsWith(PREFISSO_ISTAT_LECCE)
    ) {
        throw errore(
            'Il Comune deve appartenere alla Provincia di Lecce',
            'INVALID_TERRITORY'
        );
    }

    const { rows } = await database.query(`
        SELECT codice_istat_comune, nome_comune
        FROM public.pixel_confini_comunali
        WHERE codice_istat_comune = $1
          AND codice_istat_comune LIKE '075%'
        LIMIT 1
    `, [codice]);

    if (!rows[0]) {
        throw errore(
            'Codice ISTAT non presente nel catalogo dei Comuni della Provincia di Lecce',
            'UNKNOWN_MUNICIPALITY'
        );
    }

    return rows[0];
}

/**
 * Registra una rassegna.
 * Se l'identificativo esiste già, restituisce la rassegna esistente
 * senza sovrascriverne i dati.
 */
export async function creaRassegna(database, input) {
    validaInputOggetto(input, 'Dati rassegna');

    const identificativo = testoObbligatorio(
        input.identificativo,
        'identificativo',
        180
    );

    const titolo = testoObbligatorio(
        input.titolo,
        'titolo'
    );

    const descrizione = testoFacoltativo(
        input.descrizione,
        'descrizione'
    );

    const organizzatore = testoFacoltativo(
        input.organizzatore,
        'organizzatore'
    );

    const categoria = testoFacoltativo(
        input.categoria,
        'categoria',
        80
    );

    const dataInizio = validaDataCalendario(
        input.data_inizio,
        'data_inizio'
    );

    const dataFine = validaDataCalendario(
        input.data_fine,
        'data_fine'
    );

    if (
        dataInizio &&
        dataFine &&
        dataFine < dataInizio
    ) {
        throw errore(
            'La data finale della rassegna precede quella iniziale',
            'INVALID_DATE_RANGE'
        );
    }

    const metadata = oggettoValido(
        input.metadata ?? {},
        'metadata'
    );

    return conTransazione(database, async client => {
        const comune = await verificaComune(
            client,
            input.codice_istat_comune
        );

        const provincia = input.provincia ?? PROVINCIA_V1;

        if (provincia !== PROVINCIA_V1) {
            throw errore(
                'La V1 supporta esclusivamente la Provincia di Lecce',
                'INVALID_TERRITORY'
            );
        }

        const { rows } = await client.query(`
            INSERT INTO public.event_rassegne (
                identificativo,
                titolo,
                descrizione,
                codice_istat_comune,
                comune,
                provincia,
                organizzatore,
                categoria,
                data_inizio,
                data_fine,
                metadata
            )
            VALUES (
                $1,$2,$3,$4,$5,'LE',$6,$7,$8,$9,$10::jsonb
            )
            ON CONFLICT (identificativo) DO NOTHING
            RETURNING *
        `, [
            identificativo,
            titolo,
            descrizione,
            comune.codice_istat_comune,
            comune.nome_comune,
            organizzatore,
            categoria,
            dataInizio,
            dataFine,
            JSON.stringify(metadata)
        ]);

        if (rows[0]) {
            return { creata: true, rassegna: rows[0] };
        }

        const esistente = await client.query(`
            SELECT *
            FROM public.event_rassegne
            WHERE identificativo = $1
            LIMIT 1
        `, [identificativo]);

        const rassegna = esistente.rows[0];

        if (
            !rassegna ||
            rassegna.codice_istat_comune !== comune.codice_istat_comune
        ) {
            throw errore(
                'Identificativo già utilizzato da un’altra rassegna',
                'RASSEGNA_IDENTITY_CONFLICT'
            );
        }

        return { creata: false, rassegna };
    });
}

/**
 * Registra una pagina HTML, un PDF, un'immagine o un'altra fonte.
 */
export async function registraFonteRassegna(database, input) {
    validaInputOggetto(input, 'Dati fonte');

    const rassegnaId = validaId(
        input.rassegna_id,
        'rassegna_id'
    );

    const url = validaUrl(input.url);

    const tipo = input.tipo_fonte ?? 'HTML';

    if (!TIPI_FONTE.has(tipo)) {
        throw errore('Tipo fonte non valido', 'INVALID_SOURCE_TYPE');
    }

    const titoloDocumento = testoFacoltativo(
        input.titolo_documento,
        'titolo_documento'
    );

    const attendibilita = input.attendibilita ?? 50;

    if (
        !Number.isInteger(attendibilita) ||
        attendibilita < 0 ||
        attendibilita > 100
    ) {
        throw errore('Attendibilità fuori intervallo', 'INVALID_INPUT');
    }

    const metadata = oggettoValido(
        input.metadata ?? {},
        'metadata'
    );

    return conTransazione(database, async client => {
        const { rows } = await client.query(`
            INSERT INTO public.event_rassegna_fonti (
                rassegna_id,
                tipo_fonte,
                url,
                dominio,
                titolo_documento,
                attendibilita,
                metadata
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
            ON CONFLICT (rassegna_id, url)
            DO UPDATE SET
                tipo_fonte = EXCLUDED.tipo_fonte,
                dominio = EXCLUDED.dominio,
                titolo_documento = COALESCE(
                    EXCLUDED.titolo_documento,
                    event_rassegna_fonti.titolo_documento
                ),
                attendibilita = EXCLUDED.attendibilita,
                metadata = EXCLUDED.metadata,
                updated_at = now()
            RETURNING *
        `, [
            rassegnaId,
            tipo,
            url.href,
            url.hostname,
            titoloDocumento,
            attendibilita,
            JSON.stringify(metadata)
        ]);

        return rows[0];
    });
}

/**
 * Crea una versione del programma.
 * Il contenuto viene hashato: lo stesso programma non viene duplicato.
 */
export async function registraVersioneRassegna(database, input) {
    validaInputOggetto(input, 'Dati versione');

    const rassegnaId = validaId(
        input.rassegna_id,
        'rassegna_id'
    );

    const fonteId = validaId(
        input.fonte_id,
        'fonte_id',
        { opzionale: true }
    );

    const contenuto = oggettoValido(
        input.contenuto,
        'contenuto'
    );

    const riepilogo = oggettoValido(
        input.riepilogo_modifiche ?? {},
        'riepilogo_modifiche'
    );

    const hash = hashProgramma(contenuto);

    return conTransazione(database, async client => {
        const parent = await client.query(`
            SELECT id
            FROM public.event_rassegne
            WHERE id = $1
            FOR UPDATE
        `, [rassegnaId]);

        if (!parent.rows[0]) {
            throw errore('Rassegna non trovata', 'RASSEGNA_NOT_FOUND');
        }

        if (fonteId != null) {
            const fonte = await client.query(`
                SELECT id
                FROM public.event_rassegna_fonti
                WHERE id = $1 AND rassegna_id = $2
            `, [fonteId, rassegnaId]);

            if (!fonte.rows[0]) {
                throw errore(
                    'La fonte non appartiene alla rassegna',
                    'SOURCE_RASSEGNA_MISMATCH'
                );
            }
        }

        const precedente = await client.query(`
            SELECT *
            FROM public.event_rassegna_versioni
            WHERE rassegna_id = $1 AND hash_programma = $2
            LIMIT 1
        `, [rassegnaId, hash]);

        if (precedente.rows[0]) {
            const versione = precedente.rows[0];

            if (fonteId != null) {
                await client.query(`
                    INSERT INTO public.event_rassegna_versioni_fonti (
                        rassegna_id,
                        versione_id,
                        fonte_id
                    )
                    VALUES ($1, $2, $3)
                    ON CONFLICT (versione_id, fonte_id)
                    DO UPDATE SET
                        ultima_rilevazione_il = now()
                `, [
                    rassegnaId,
                    versione.id,
                    fonteId
                ]);
            }

            return {
                nuova: false,
                versione
            };
        }

        const progressivo = await client.query(`
            SELECT COALESCE(MAX(numero_versione), 0) + 1 AS prossimo
            FROM public.event_rassegna_versioni
            WHERE rassegna_id = $1
        `, [rassegnaId]);

        const { rows } = await client.query(`
            INSERT INTO public.event_rassegna_versioni (
                rassegna_id,
                fonte_id,
                numero_versione,
                hash_programma,
                contenuto,
                riepilogo_modifiche
            )
            VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)
            RETURNING *
        `, [
            rassegnaId,
            fonteId,
            progressivo.rows[0].prossimo,
            hash,
            JSON.stringify(contenuto),
            JSON.stringify(riepilogo)
        ]);

        const versione = rows[0];

        if (fonteId != null) {
            await client.query(`
                INSERT INTO public.event_rassegna_versioni_fonti (
                    rassegna_id,
                    versione_id,
                    fonte_id
                )
                VALUES ($1, $2, $3)
                ON CONFLICT (versione_id, fonte_id)
                DO UPDATE SET
                    ultima_rilevazione_il = now()
            `, [
                rassegnaId,
                versione.id,
                fonteId
            ]);
        }

        return {
            nuova: true,
            versione
        };
    });
}

/**
 * Inserisce o aggiorna un appuntamento della rassegna.
 * Non crea e non modifica direttamente public.eventi.
 *
 * I campi facoltativi non valorizzati non cancellano quelli esistenti.
 * Gli stati protetti non possono essere sovrascritti dall'estrattore.
 */
export async function upsertAppuntamentoRassegna(database, input) {
    validaInputOggetto(input, 'Dati appuntamento');

    const rassegnaId = validaId(
        input.rassegna_id,
        'rassegna_id'
    );

    const versioneId = validaId(
        input.versione_id,
        'versione_id',
        { opzionale: true }
    );

    const fonteId = validaId(
        input.fonte_id,
        'fonte_id',
        { opzionale: true }
    );

    const eventoId = validaId(
        input.evento_id,
        'evento_id',
        {
            opzionale: true,
            massimo: 2147483647
        }
    );

    const riferimento = testoObbligatorio(
        input.riferimento_esterno,
        'riferimento_esterno'
    );

    const titolo = testoObbligatorio(
        input.titolo,
        'titolo'
    );

    const descrizione = testoFacoltativo(
        input.descrizione,
        'descrizione'
    );

    const luogoNome = testoFacoltativo(
        input.luogo_nome,
        'luogo_nome'
    );

    const indirizzo = testoFacoltativo(
        input.indirizzo,
        'indirizzo'
    );

    const comune = testoFacoltativo(
        input.comune,
        'comune'
    );

    const categoria = testoFacoltativo(
        input.categoria,
        'categoria'
    );

    const hashContenuto = testoFacoltativo(
        input.hash_contenuto,
        'hash_contenuto'
    );

    const stato = input.stato ?? 'DA_VERIFICARE';

    if (
        typeof stato !== 'string' ||
        !STATI_APPUNTAMENTO.has(stato)
    ) {
        throw errore('Stato appuntamento non valido', 'INVALID_STATUS');
    }

    if (STATI_PROTETTI.has(stato)) {
        throw errore(
            'Lo stato richiesto è riservato alla gestione amministrativa',
            'PROTECTED_STATUS'
        );
    }

    const confidenceFornita = input.confidence != null;

    const confidence = confidenceFornita
        ? input.confidence
        : 50;

    if (
        !Number.isInteger(confidence) ||
        confidence < 0 ||
        confidence > 100
    ) {
        throw errore('Confidence fuori intervallo', 'INVALID_INPUT');
    }

    const dataInizio = validaIstante(
        input.data_inizio,
        'data_inizio'
    );

    const dataFine = validaIstante(
        input.data_fine,
        'data_fine'
    );

    if (
        dataInizio &&
        dataFine &&
        Date.parse(dataFine) < Date.parse(dataInizio)
    ) {
        throw errore(
            'La data finale precede quella iniziale',
            'INVALID_DATE_RANGE'
        );
    }

    const payloadFornito = input.payload != null;

    const payload = oggettoValido(
        input.payload ?? {},
        'payload'
    );

    return conTransazione(database, async client => {
        if (versioneId != null) {
            const versione = await client.query(`
                SELECT id
                FROM public.event_rassegna_versioni
                WHERE id = $1 AND rassegna_id = $2
            `, [versioneId, rassegnaId]);

            if (!versione.rows[0]) {
                throw errore(
                    'La versione non appartiene alla rassegna',
                    'VERSION_RASSEGNA_MISMATCH'
                );
            }
        }

        if (fonteId != null) {
            const fonte = await client.query(`
                SELECT id
                FROM public.event_rassegna_fonti
                WHERE id = $1 AND rassegna_id = $2
            `, [fonteId, rassegnaId]);

            if (!fonte.rows[0]) {
                throw errore(
                    'La fonte non appartiene alla rassegna',
                    'SOURCE_RASSEGNA_MISMATCH'
                );
            }
        }

        const { rows } = await client.query(`
            INSERT INTO public.event_rassegna_appuntamenti (
                rassegna_id,
                versione_id,
                fonte_id,
                evento_id,
                riferimento_esterno,
                titolo,
                descrizione,
                data_inizio,
                data_fine,
                luogo_nome,
                indirizzo,
                comune,
                categoria,
                confidence,
                stato,
                hash_contenuto,
                payload
            )
            VALUES (
                $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb
            )
            ON CONFLICT (rassegna_id, riferimento_esterno)
            DO UPDATE SET
                versione_id = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.versione_id
                    ELSE COALESCE(
                        EXCLUDED.versione_id,
                        event_rassegna_appuntamenti.versione_id
                    )
                END,
                fonte_id = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.fonte_id
                    ELSE COALESCE(
                        EXCLUDED.fonte_id,
                        event_rassegna_appuntamenti.fonte_id
                    )
                END,
                evento_id = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.evento_id
                    ELSE COALESCE(
                        EXCLUDED.evento_id,
                        event_rassegna_appuntamenti.evento_id
                    )
                END,
                titolo = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.titolo
                    ELSE EXCLUDED.titolo
                END,
                descrizione = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.descrizione
                    ELSE COALESCE(
                        EXCLUDED.descrizione,
                        event_rassegna_appuntamenti.descrizione
                    )
                END,
                data_inizio = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.data_inizio
                    ELSE COALESCE(
                        EXCLUDED.data_inizio,
                        event_rassegna_appuntamenti.data_inizio
                    )
                END,
                data_fine = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.data_fine
                    ELSE COALESCE(
                        EXCLUDED.data_fine,
                        event_rassegna_appuntamenti.data_fine
                    )
                END,
                luogo_nome = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.luogo_nome
                    ELSE COALESCE(
                        EXCLUDED.luogo_nome,
                        event_rassegna_appuntamenti.luogo_nome
                    )
                END,
                indirizzo = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.indirizzo
                    ELSE COALESCE(
                        EXCLUDED.indirizzo,
                        event_rassegna_appuntamenti.indirizzo
                    )
                END,
                comune = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.comune
                    ELSE COALESCE(
                        EXCLUDED.comune,
                        event_rassegna_appuntamenti.comune
                    )
                END,
                categoria = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.categoria
                    ELSE COALESCE(
                        EXCLUDED.categoria,
                        event_rassegna_appuntamenti.categoria
                    )
                END,
                confidence = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.confidence
                    WHEN $19::boolean
                    THEN EXCLUDED.confidence
                    ELSE event_rassegna_appuntamenti.confidence
                END,
                stato = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.stato
                    ELSE EXCLUDED.stato
                END,
                hash_contenuto = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.hash_contenuto
                    ELSE COALESCE(
                        EXCLUDED.hash_contenuto,
                        event_rassegna_appuntamenti.hash_contenuto
                    )
                END,
                payload = CASE
                    WHEN event_rassegna_appuntamenti.stato = ANY($18::varchar[])
                    THEN event_rassegna_appuntamenti.payload
                    WHEN $20::boolean
                    THEN EXCLUDED.payload
                    ELSE event_rassegna_appuntamenti.payload
                END,
                ultima_rilevazione_il = now(),
                updated_at = now()
            RETURNING *
        `, [
            rassegnaId,
            versioneId,
            fonteId,
            eventoId,
            riferimento,
            titolo,
            descrizione,
            dataInizio,
            dataFine,
            luogoNome,
            indirizzo,
            comune,
            categoria,
            confidence,
            stato,
            hashContenuto,
            JSON.stringify(payload),
            [...STATI_PROTETTI],
            confidenceFornita,
            payloadFornito
        ]);

        return rows[0];
    });
}

/**
 * Elenca le rassegne, con filtri territoriali e di stato facoltativi.
 */
export async function listaRassegne(database, options = {}) {
    validaInputOggetto(options, 'Opzioni lista rassegne');

    const {
        codice_istat_comune = null,
        stato = null,
        limit = 100,
        offset = 0
    } = options;

    const codiceIstat = validaCodiceIstatLecce(codice_istat_comune);
    const statoValido = validaStatoRassegna(stato);

    const paginazione = validaPaginazione(limit, offset, 500);

    const { rows } = await database.query(`
        SELECT r.*,
            (SELECT COUNT(*)::int
             FROM public.event_rassegna_fonti f
             WHERE f.rassegna_id = r.id) AS numero_fonti,
            (SELECT COUNT(*)::int
             FROM public.event_rassegna_appuntamenti a
             WHERE a.rassegna_id = r.id) AS numero_appuntamenti
        FROM public.event_rassegne r
        WHERE ($1::varchar IS NULL OR r.codice_istat_comune = $1)
          AND ($2::varchar IS NULL OR r.stato = $2)
        ORDER BY r.updated_at DESC, r.id DESC
        LIMIT $3 OFFSET $4
    `, [
        codiceIstat,
        statoValido,
        paginazione.limit,
        paginazione.offset
    ]);

    return rows;
}

/**
 * Elenca gli appuntamenti di una rassegna.
 */
export async function listaAppuntamentiRassegna(
    database,
    rassegnaId,
    options = {}
) {
    validaInputOggetto(options, 'Opzioni lista appuntamenti');

    rassegnaId = validaId(rassegnaId, 'rassegna_id');

    const {
        stato = null,
        limit = 200,
        offset = 0
    } = options;

    const statoValido = validaStatoAppuntamento(stato);

    const paginazione = validaPaginazione(limit, offset, 1000);

    const { rows } = await database.query(`
        SELECT a.*
        FROM public.event_rassegna_appuntamenti a
        WHERE a.rassegna_id = $1
          AND ($2::varchar IS NULL OR a.stato = $2)
        ORDER BY a.data_inizio NULLS LAST, a.id
        LIMIT $3 OFFSET $4
    `, [
        rassegnaId,
        statoValido,
        paginazione.limit,
        paginazione.offset
    ]);

    return rows;
}
