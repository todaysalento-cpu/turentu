
export const VERSIONE_DATETIME =
    'TURENTU_EVENT_DATETIME_V1';

const FUSO = 'Europe/Rome';

const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: FUSO,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
});

function componentiLocali(timestamp) {
    return Object.fromEntries(
        formatter.formatToParts(new Date(timestamp))
            .filter(x => x.type !== 'literal')
            .map(x => [x.type, x.value])
    );
}

export function convertiOraItaliana(data, ora) {
    if (
        !/^\d{4}-\d{2}-\d{2}$/.test(data ?? '') ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(ora ?? '')
    ) {
        throw new Error('DATA_ORA_NON_VALIDA');
    }

    const riferimento = Date.parse(
        `${data}T${ora}:00Z`
    );

    if (
        !Number.isFinite(riferimento) ||
        new Date(riferimento)
            .toISOString()
            .slice(0, 16) !== `${data}T${ora}`
    ) {
        throw new Error('DATA_ORA_NON_VALIDA');
    }

    const candidati = [];

    // Ricerca degli offset compatibili con Europe/Rome.
    // Non dipende dal fuso del server.

    for (let offset = -180; offset <= 180; offset += 15) {
        const timestamp =
            riferimento - offset * 60000;

        const p = componentiLocali(timestamp);

        const dataLocale =
            `${p.year}-${p.month}-${p.day}`;

        const oraLocale =
            `${p.hour}:${p.minute}`;

        if (
            dataLocale === data &&
            oraLocale === ora &&
            p.second === '00'
        ) {
            candidati.push(timestamp);
        }
    }

    if (!candidati.length) {
        throw new Error('ORA_LOCALE_INESISTENTE');
    }

    if (candidati.length !== 1) {
        throw new Error('ORA_LOCALE_AMBIGUA');
    }

    return new Date(candidati[0]).toISOString();
}

export function convertiOccorrenza(
    occorrenza,
    { adesso = new Date() } = {}
) {
    const risultato = {
        versione: VERSIONE_DATETIME,
        fuso: FUSO,
        valido: false,
        importabile: false,
        data_inizio_utc: null,
        data_fine_utc: null,
        durata_minuti: null,
        problemi: []
    };

    try {
        risultato.data_inizio_utc =
            convertiOraItaliana(
                occorrenza.data_inizio,
                occorrenza.ora_inizio
            );

        if (
            !occorrenza.data_fine ||
            !occorrenza.ora_fine
        ) {
            risultato.problemi.push(
                'ORARIO_FINE_MANCANTE'
            );

            return risultato;
        }

        risultato.data_fine_utc =
            convertiOraItaliana(
                occorrenza.data_fine,
                occorrenza.ora_fine
            );

        const inizio = Date.parse(
            risultato.data_inizio_utc
        );

        const fine = Date.parse(
            risultato.data_fine_utc
        );

        risultato.durata_minuti =
            (fine - inizio) / 60000;

        if (fine <= inizio) {
            risultato.problemi.push(
                'DURATA_NON_VALIDA'
            );

            return risultato;
        }

        risultato.valido = true;

        if (inizio <= adesso.getTime()) {
            risultato.problemi.push(
                'EVENTO_GIA_INIZIATO'
            );
        }

        if (
            occorrenza.fineGiornoSuccessivo ||
            occorrenza.data_fine !==
                occorrenza.data_inizio
        ) {
            risultato.problemi.push(
                'FINE_GIORNO_SUCCESSIVO_DA_VERIFICARE'
            );
        }

        risultato.importabile =
            risultato.problemi.length === 0;

        return risultato;

    } catch (errore) {
        risultato.problemi.push(errore.message);
        return risultato;
    }
}
