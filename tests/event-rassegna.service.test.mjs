import test from 'node:test';
import assert from 'node:assert/strict';

import {
    creaRassegna,
    registraFonteRassegna,
    registraVersioneRassegna,
    upsertAppuntamentoRassegna,
    listaAppuntamentiRassegna,
 listaRassegne
} from '../services/eventi/event-rassegna.service.js';

function fixture({
    comuneValido = true,
    failOn = null,
    appointment = null
} = {}) {
const state = {
    queries: [],
    versions: new Map(),
    versionSources: new Map(),
    sources: new Map([
        [101, { id: 101, rassegna_id: 1 }],
        [102, { id: 102, rassegna_id: 1 }],
        [201, { id: 201, rassegna_id: 2 }]
    ]),
    nextVersion: 1,
        released: false,
        rassegna: {
            id: 1,
            identificativo: 'estate-lecce-2027',
            codice_istat_comune: '075035'
        },
        appointment: appointment ? { ...appointment } : null
    };

    const client = {
        async query(sql, params = []) {
            state.queries.push({ sql, params });

            if (failOn && sql.includes(failOn)) {
                throw new Error('Errore DB simulato');
            }

            if (
                sql === 'BEGIN' ||
                sql === 'COMMIT' ||
                sql === 'ROLLBACK'
            ) {
                return { rows: [], rowCount: 0 };
            }

            if (sql.includes('pixel_confini_comunali')) {
                return {
                    rows: comuneValido
                        ? [{
                            codice_istat_comune: '075035',
                            nome_comune: 'Lecce'
                        }]
                        : []
                };
            }

            if (sql.includes('INSERT INTO public.event_rassegne (')) {
                return {
                    rows: [{
                        id: 1,
                        identificativo: params[0],
                        titolo: params[1],
                        codice_istat_comune: params[3],
                        comune: params[4],
                        provincia: 'LE',
                        data_inizio: params[7],
                        data_fine: params[8]
                    }]
                };
            }

            if (
                sql.includes('SELECT *') &&
                sql.includes('public.event_rassegne') &&
                sql.includes('identificativo')
            ) {
                return { rows: [state.rassegna] };
            }

            if (
                sql.includes('FROM public.event_rassegne') &&
                sql.includes('FOR UPDATE')
            ) {
                return { rows: [{ id: 1 }] };
            }
if (
    sql.includes('FROM public.event_rassegna_fonti') &&
    sql.includes('WHERE id = $1 AND rassegna_id = $2')
) {
    const fonte = state.sources.get(Number(params[0]));

    return {
        rows: fonte && fonte.rassegna_id === Number(params[1])
            ? [fonte]
            : []
    };
}

            if (
                sql.includes('FROM public.event_rassegna_versioni') &&
                sql.includes('hash_programma')
            ) {
                const key = `${params[0]}:${params[1]}`;
                const existing = state.versions.get(key);

                return { rows: existing ? [existing] : [] };
            }

            if (sql.includes('MAX(numero_versione)')) {
                return {
                    rows: [{ prossimo: state.nextVersion }]
                };
            }
if (
    sql.includes(
        'INSERT INTO public.event_rassegna_versioni_fonti'
    )
) {
    const key = `${params[1]}:${params[2]}`;
    const precedente = state.versionSources.get(key);

    const relazione = precedente
        ? {
            ...precedente,
            ultima_rilevazione_il: 'AGGIORNATA'
        }
        : {
            rassegna_id: params[0],
            versione_id: params[1],
            fonte_id: params[2],
            prima_rilevazione_il: 'CREATA',
            ultima_rilevazione_il: 'CREATA'
        };

    state.versionSources.set(key, relazione);

    return { rows: [relazione], rowCount: 1 };
}
            if (
                sql.includes('INSERT INTO public.event_rassegna_versioni')
            ) {
                const versione = {
                    id: state.nextVersion,
                    rassegna_id: params[0],
                    fonte_id: params[1],
                    numero_versione: params[2],
                    hash_programma: params[3],
                    contenuto: JSON.parse(params[4])
                };

                state.versions.set(
                    `${params[0]}:${params[3]}`,
                    versione
                );

                state.nextVersion++;

                return { rows: [versione] };
            }

            if (
                sql.includes(
                    'INSERT INTO public.event_rassegna_appuntamenti'
                )
            ) {
                const protetti = params[17];

                if (state.appointment) {
                    const esistente = state.appointment;
                    const protetto = protetti.includes(esistente.stato);

                    if (!protetto) {
                        esistente.versione_id = params[1];
                        esistente.fonte_id = params[2];
                        esistente.evento_id = params[3];
                        esistente.riferimento_esterno = params[4];
                        esistente.titolo = params[5];
                        esistente.descrizione = params[6];
                        esistente.data_inizio = params[7];
                        esistente.data_fine = params[8];
                        esistente.luogo_nome = params[9];
                        esistente.indirizzo = params[10];
                        esistente.comune = params[11];
                        esistente.categoria = params[12];
                        esistente.confidence = params[13];
                        esistente.stato = params[14];
                        esistente.hash_contenuto = params[15];
                        esistente.payload = JSON.parse(params[16]);
                    }

                    esistente.ultima_rilevazione_il = 'AGGIORNATA';
                    esistente.updated_at = 'AGGIORNATO';

                    return { rows: [esistente] };
                }

                state.appointment = {
                    id: 10,
                    rassegna_id: params[0],
                    riferimento_esterno: params[4],
                    titolo: params[5],
                    data_inizio: params[7],
                    luogo_nome: params[9],
                    stato: params[14],
                    payload: JSON.parse(params[16])
                };

                return { rows: [state.appointment] };
            }

            return { rows: [], rowCount: 1 };
        },

        release() {
            state.released = true;
        }
    };

    const pool = {
        totalCount: 1,
        async connect() {
            return client;
        }
    };

    return { pool, state };
}

function inputRassegna(extra = {}) {
    return {
        identificativo: 'estate-lecce-2027',
        titolo: 'Estate a Lecce',
        codice_istat_comune: '075035',
        ...extra
    };
}

test('rassegna: crea una rassegna con Comune ISTAT verificato', async () => {
    const f = fixture();

    const result = await creaRassegna(f.pool, inputRassegna());

    assert.equal(result.creata, true);
    assert.equal(result.rassegna.comune, 'Lecce');
    assert.equal(result.rassegna.provincia, 'LE');

    assert.equal(f.state.queries.at(-1).sql, 'COMMIT');
    assert.equal(f.state.released, true);
});

test('rassegna: accetta date di calendario valide', async () => {
    const f = fixture();

    const result = await creaRassegna(
        f.pool,
        inputRassegna({
            data_inizio: '2026-08-15',
            data_fine: '2026-08-30'
        })
    );

    assert.equal(result.creata, true);
    assert.equal(result.rassegna.data_inizio, '2026-08-15');
    assert.equal(result.rassegna.data_fine, '2026-08-30');

    const insert = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegne')
    );

    assert.equal(insert.params[7], '2026-08-15');
    assert.equal(insert.params[8], '2026-08-30');
    assert.equal(f.state.queries.at(-1).sql, 'COMMIT');
});

test('rassegna: rifiuta una data di calendario inesistente', async () => {
    const f = fixture();

    await assert.rejects(
        creaRassegna(
            f.pool,
            inputRassegna({
                data_inizio: '2026-02-30'
            })
        ),
        error => error.code === 'INVALID_DATE'
    );

    assert.equal(f.state.queries.length, 0);
    assert.equal(f.state.released, false);
});

test('rassegna: rifiuta un formato data diverso da YYYY-MM-DD', async () => {
    const f = fixture();

    await assert.rejects(
        creaRassegna(
            f.pool,
            inputRassegna({
                data_inizio: '15/08/2026'
            })
        ),
        error => error.code === 'INVALID_DATE'
    );

    assert.equal(f.state.queries.length, 0);
});

test('rassegna: rifiuta data finale precedente a quella iniziale', async () => {
    const f = fixture();

    await assert.rejects(
        creaRassegna(
            f.pool,
            inputRassegna({
                data_inizio: '2026-08-30',
                data_fine: '2026-08-15'
            })
        ),
        error => error.code === 'INVALID_DATE_RANGE'
    );

    assert.equal(f.state.queries.length, 0);
});

test('rassegna: accetta entrambe le date null', async () => {
    const f = fixture();

    const result = await creaRassegna(
        f.pool,
        inputRassegna({
            data_inizio: null,
            data_fine: null
        })
    );

    assert.equal(result.creata, true);
    assert.equal(result.rassegna.data_inizio, null);
    assert.equal(result.rassegna.data_fine, null);

    const insert = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegne')
    );

    assert.equal(insert.params[7], null);
    assert.equal(insert.params[8], null);
    assert.equal(f.state.queries.at(-1).sql, 'COMMIT');
});

test('rassegna: converte date vuote in null', async () => {
    const f = fixture();

    const result = await creaRassegna(
        f.pool,
        inputRassegna({
            data_inizio: '',
            data_fine: ''
        })
    );

    assert.equal(result.creata, true);
    assert.equal(result.rassegna.data_inizio, null);
    assert.equal(result.rassegna.data_fine, null);
});

test('rassegna: rifiuta un Comune non presente nel catalogo', async () => {
    const f = fixture({ comuneValido: false });

    await assert.rejects(
        creaRassegna(f.pool, {
            identificativo: 'test-2027',
            titolo: 'Test',
            codice_istat_comune: '075035'
        }),
        error => error.code === 'UNKNOWN_MUNICIPALITY'
    );

    assert.equal(
        f.state.queries.some(q =>
            q.sql.includes('INSERT INTO public.event_rassegne')
        ),
        false
    );

    assert.equal(f.state.queries.at(-1).sql, 'ROLLBACK');
    assert.equal(f.state.released, true);
});

test('rassegna: rifiuta un codice ISTAT fuori dalla Provincia di Lecce', async () => {
    const f = fixture();

    await assert.rejects(
        creaRassegna(f.pool, {
            identificativo: 'test-2027',
            titolo: 'Test',
            codice_istat_comune: '072006'
        }),
        error => error.code === 'INVALID_TERRITORY'
    );

    assert.equal(f.state.queries.length, 3);
    assert.equal(
        f.state.queries[1].sql,
        "SET LOCAL lock_timeout = '10s'"
    );
    assert.equal(f.state.queries.at(-1).sql, 'ROLLBACK');
});

test('versioni: lo stesso programma non viene registrato due volte', async () => {
    const f = fixture();

    const input = {
        rassegna_id: 1,
        contenuto: {
            titolo: 'Estate 2027',
            appuntamenti: [
                { titolo: 'Concerto', data: '2027-07-10' }
            ]
        }
    };

    const prima = await registraVersioneRassegna(f.pool, input);
    const seconda = await registraVersioneRassegna(f.pool, input);

    assert.equal(prima.nuova, true);
    assert.equal(seconda.nuova, false);
    assert.equal(
        prima.versione.hash_programma,
        seconda.versione.hash_programma
    );
    assert.equal(f.state.nextVersion, 2);
});

test('versioni: un programma modificato crea una nuova versione', async () => {
    const f = fixture();

    const prima = await registraVersioneRassegna(f.pool, {
        rassegna_id: 1,
        contenuto: { appuntamenti: ['Concerto'] }
    });

    const seconda = await registraVersioneRassegna(f.pool, {
        rassegna_id: 1,
        contenuto: { appuntamenti: ['Concerto', 'Teatro'] }
    });

    assert.equal(prima.versione.numero_versione, 1);
    assert.equal(seconda.versione.numero_versione, 2);

    assert.notEqual(
        prima.versione.hash_programma,
        seconda.versione.hash_programma
    );
});
test('versioni: due fonti con lo stesso programma condividono una versione', async () => {
    const f = fixture();

    const contenuto = {
        titolo: 'Estate 2027',
        appuntamenti: ['Concerto', 'Teatro']
    };

    const prima = await registraVersioneRassegna(f.pool, {
        rassegna_id: 1,
        fonte_id: 101,
        contenuto
    });

    const seconda = await registraVersioneRassegna(f.pool, {
        rassegna_id: 1,
        fonte_id: 102,
        contenuto
    });

    assert.equal(prima.nuova, true);
    assert.equal(seconda.nuova, false);

    assert.equal(prima.versione.id, seconda.versione.id);
    assert.equal(f.state.nextVersion, 2);
    assert.equal(f.state.versions.size, 1);
    assert.equal(f.state.versionSources.size, 2);

    assert.ok(f.state.versionSources.has('1:101'));
    assert.ok(f.state.versionSources.has('1:102'));
});

test('versioni: la stessa fonte non crea relazioni duplicate', async () => {
    const f = fixture();

    const input = {
        rassegna_id: 1,
        fonte_id: 101,
        contenuto: {
            titolo: 'Estate 2027'
        }
    };

    const prima = await registraVersioneRassegna(f.pool, input);
    const seconda = await registraVersioneRassegna(f.pool, input);

    assert.equal(prima.nuova, true);
    assert.equal(seconda.nuova, false);
    assert.equal(f.state.versionSources.size, 1);

    assert.equal(
        f.state.versionSources.get('1:101').ultima_rilevazione_il,
        'AGGIORNATA'
    );
});

test('versioni: un nuovo programma crea una versione con la propria fonte', async () => {
    const f = fixture();

    const prima = await registraVersioneRassegna(f.pool, {
        rassegna_id: 1,
        fonte_id: 101,
        contenuto: {
            appuntamenti: ['Concerto']
        }
    });

    const seconda = await registraVersioneRassegna(f.pool, {
        rassegna_id: 1,
        fonte_id: 102,
        contenuto: {
            appuntamenti: ['Concerto', 'Teatro']
        }
    });

    assert.equal(prima.nuova, true);
    assert.equal(seconda.nuova, true);

    assert.equal(prima.versione.numero_versione, 1);
    assert.equal(seconda.versione.numero_versione, 2);

    assert.equal(f.state.versions.size, 2);
    assert.equal(f.state.versionSources.size, 2);

    assert.ok(f.state.versionSources.has('1:101'));
    assert.ok(f.state.versionSources.has('2:102'));
});

test('versioni: rifiuta una fonte appartenente a un’altra rassegna', async () => {
    const f = fixture();

    await assert.rejects(
        registraVersioneRassegna(f.pool, {
            rassegna_id: 1,
            fonte_id: 201,
            contenuto: {
                titolo: 'Estate 2027'
            }
        }),
        error => error.code === 'SOURCE_RASSEGNA_MISMATCH'
    );

    assert.equal(f.state.versions.size, 0);
    assert.equal(f.state.versionSources.size, 0);
    assert.equal(f.state.queries.at(-1).sql, 'ROLLBACK');
});
test('appuntamenti: preserva gli stati protetti nella query SQL', async () => {
    const f = fixture();

    await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-001',
        titolo: 'Concerto aggiornato',
        stato: 'CANDIDATO'
    });

    const query = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegna_appuntamenti')
    );

    assert.ok(query);
    assert.match(query.sql, /CASE[\s\S]*ANY\(\$18::varchar\[\]\)/);

    for (const campo of [
        'titolo',
        'descrizione',
        'data_inizio',
        'data_fine',
        'luogo_nome',
        'indirizzo',
        'comune',
        'categoria',
        'confidence',
        'stato',
        'hash_contenuto',
        'payload'
    ]) {
        assert.ok(
            query.sql.includes(`${campo} = CASE`),
            `Manca la protezione del campo ${campo}`
        );

        assert.ok(
            query.sql.includes(
                `THEN event_rassegna_appuntamenti.${campo}`
            ),
            `Il campo ${campo} non conserva il valore precedente`
        );
    }

    assert.match(query.sql, /ultima_rilevazione_il = now\(\)/);
    assert.match(query.sql, /updated_at = now\(\)/);

    assert.deepEqual(query.params[17], [
        'APPROVATO',
        'IMPORTATO',
        'MODIFICATO',
   'SCARTATO'
    ]);

    assert.equal(f.state.queries.at(-1).sql, 'COMMIT');
});

test('appuntamenti: un appuntamento MODIFICATO conserva i dati manuali', async () => {
    const originale = {
        id: 10,
        rassegna_id: 1,
        riferimento_esterno: 'evento-001',
        titolo: 'Titolo corretto manualmente',
        data_inizio: '2027-07-10T20:00:00.000Z',
        luogo_nome: 'Piazza del Duomo',
        comune: 'Lecce',
        stato: 'MODIFICATO',
        confidence: 95,
        payload: { origine: 'admin' }
    };

    const f = fixture({ appointment: originale });

    const result = await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-001',
        titolo: 'Titolo trovato dall’estrattore',
        data_inizio: '2027-07-11T21:00:00.000Z',
        luogo_nome: 'Altro luogo',
        comune: 'Surbo',
        confidence: 50,
        stato: 'CANDIDATO',
        payload: { origine: 'estrattore' }
    });

    assert.equal(result.titolo, 'Titolo corretto manualmente');
    assert.equal(result.data_inizio, '2027-07-10T20:00:00.000Z');
    assert.equal(result.luogo_nome, 'Piazza del Duomo');
    assert.equal(result.comune, 'Lecce');
    assert.equal(result.stato, 'MODIFICATO');
    assert.equal(result.confidence, 95);
    assert.deepEqual(result.payload, { origine: 'admin' });

    assert.equal(result.ultima_rilevazione_il, 'AGGIORNATA');
    assert.equal(result.updated_at, 'AGGIORNATO');
    assert.equal(f.state.queries.at(-1).sql, 'COMMIT');
});

test('appuntamenti: rifiuta stati riservati alla gestione amministrativa', async () => {
    for (const stato of [
        'APPROVATO',
        'IMPORTATO',
        'MODIFICATO',
'SCARTATO'
    ]) {
        const f = fixture();

        await assert.rejects(
            upsertAppuntamentoRassegna(f.pool, {
                rassegna_id: 1,
                riferimento_esterno: 'evento-001',
                titolo: 'Concerto',
                stato
            }),
            error => error.code === 'PROTECTED_STATUS'
        );

        assert.equal(
            f.state.queries.length,
            0,
            `Lo stato ${stato} non deve avviare una transazione`
        );
    }
});

test('ID: rifiuta valori non validi per rassegna_id', async () => {
    const valoriNonValidi = [
        0,
        -1,
        1.5,
        NaN,
        Infinity,
        true,
        false,
        '',
        ' ',
        'abc',
        '1.5',
        '-1',
        '0',
        '01',
        Number.MAX_SAFE_INTEGER + 1
    ];

    for (const valore of valoriNonValidi) {
        const f = fixture();

        await assert.rejects(
            registraVersioneRassegna(f.pool, {
                rassegna_id: valore,
                contenuto: { titolo: 'Test' }
            }),
            error => error.code === 'INVALID_ID',
            `Valore non valido accettato: ${String(valore)}`
        );

        assert.equal(
            f.state.queries.length,
            0,
            `È stata eseguita una query per ID non valido: ${String(valore)}`
        );
    }
});

test('ID: accetta rassegna_id come numero o stringa numerica', async () => {
    for (const valore of [1, '1']) {
        const f = fixture();

        const result = await registraVersioneRassegna(f.pool, {
            rassegna_id: valore,
            contenuto: { titolo: 'Estate 2027' }
        });

        assert.equal(result.nuova, true);
        assert.equal(result.versione.rassegna_id, 1);
        assert.equal(f.state.queries.at(-1).sql, 'COMMIT');
    }
});

test('ID: accetta null per fonte_id e riferimenti opzionali', async () => {
    const f = fixture();

    const versione = await registraVersioneRassegna(f.pool, {
        rassegna_id: 1,
        fonte_id: null,
        contenuto: { titolo: 'Estate 2027' }
    });

    assert.equal(versione.nuova, true);
    assert.equal(versione.versione.fonte_id, null);

    const appuntamento = await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        versione_id: null,
        fonte_id: null,
        evento_id: null,
        riferimento_esterno: 'evento-null',
        titolo: 'Concerto',
        stato: 'CANDIDATO'
    });

    assert.equal(appuntamento.rassegna_id, 1);
    assert.equal(f.state.queries.at(-1).sql, 'COMMIT');
});

test('ID: rifiuta riferimenti opzionali non validi', async () => {
    const casi = [
        { campo: 'versione_id', valore: true },
        { campo: 'versione_id', valore: 1.5 },
        { campo: 'fonte_id', valore: 'abc' },
        { campo: 'fonte_id', valore: 0 },
        { campo: 'evento_id', valore: false },
        { campo: 'evento_id', valore: -1 },
        { campo: 'evento_id', valore: 2147483648 }
    ];

    for (const caso of casi) {
        const f = fixture();

        const input = {
            rassegna_id: 1,
            riferimento_esterno: 'evento-001',
            titolo: 'Concerto',
            stato: 'CANDIDATO',
            [caso.campo]: caso.valore
        };

        await assert.rejects(
            upsertAppuntamentoRassegna(f.pool, input),
            error => error.code === 'INVALID_ID',
            `${caso.campo} ha accettato ${String(caso.valore)}`
        );

        assert.equal(
            f.state.queries.length,
            0,
            `Query avviata con ${caso.campo} non valido`
        );
    }
});

test('ID: rifiuta rassegna_id non valido nella registrazione fonte', async () => {
    for (const valore of [0, true, 1.5, 'abc', '']) {
        const f = fixture();

        await assert.rejects(
            registraFonteRassegna(f.pool, {
                rassegna_id: valore,
                url: 'https://example.com/programma'
            }),
            error => error.code === 'INVALID_ID'
        );

        assert.equal(f.state.queries.length, 0);
    }
});

test('ID: rifiuta rassegna_id non valido nella lista appuntamenti', async () => {
    for (const valore of [0, -1, true, 1.5, 'abc', '']) {
        const f = fixture();

        await assert.rejects(
            listaAppuntamentiRassegna(f.pool, valore),
            error => error.code === 'INVALID_ID'
        );

        assert.equal(f.state.queries.length, 0);
    }
});

test('transazioni: un errore DB esegue rollback e rilascia la connessione', async () => {
    const f = fixture({
        failOn: 'INSERT INTO public.event_rassegne'
    });

    await assert.rejects(
        creaRassegna(f.pool, {
            identificativo: 'errore-2027',
            titolo: 'Test errore',
            codice_istat_comune: '075035'
        }),
        /Errore DB simulato/
    );

    assert.equal(f.state.queries.at(-1).sql, 'ROLLBACK');
    assert.equal(f.state.released, true);
});

function creaDatabaseLista() {
    const chiamate = [];

    return {
        chiamate,

        async query(sql, params) {
            chiamate.push({ sql, params });
            return { rows: [] };
        }
    };
}

test('paginazione rassegne: usa i valori predefiniti', async () => {
    const database = creaDatabaseLista();

    await listaRassegne(database);

    assert.deepEqual(
        database.chiamate[0].params,
        [null, null, 100, 0]
    );
});

test('paginazione rassegne: accetta stringhe intere e limita il massimo', async () => {
    const database = creaDatabaseLista();

    await listaRassegne(database, {
        limit: '900',
        offset: '12'
    });

    assert.deepEqual(
        database.chiamate[0].params,
        [null, null, 500, 12]
    );
});

test('paginazione appuntamenti: usa i valori predefiniti', async () => {
    const database = creaDatabaseLista();

    await listaAppuntamentiRassegna(database, 1);

    assert.deepEqual(
        database.chiamate[0].params,
        [1, null, 200, 0]
    );
});

test('paginazione appuntamenti: accetta stringhe intere e limita il massimo', async () => {
    const database = creaDatabaseLista();

    await listaAppuntamentiRassegna(database, 1, {
        limit: '1500',
        offset: '25'
    });

    assert.deepEqual(
        database.chiamate[0].params,
        [1, null, 1000, 25]
    );
});

test('paginazione: rifiuta limit non validi', async () => {
    const valoriNonValidi = [
        0,
        -1,
        1.5,
        NaN,
        Infinity,
        null,
        '',
        'abc',
        '1.5',
        '-1',
        Number.MAX_SAFE_INTEGER + 1
    ];

    for (const limit of valoriNonValidi) {
        const database = creaDatabaseLista();

        await assert.rejects(
            () => listaRassegne(database, { limit }),
            { code: 'INVALID_PAGINATION' }
        );

        await assert.rejects(
            () => listaAppuntamentiRassegna(
                database,
                1,
                { limit }
            ),
            { code: 'INVALID_PAGINATION' }
        );

        assert.equal(database.chiamate.length, 0);
    }
});

test('paginazione: rifiuta offset non validi', async () => {
    const valoriNonValidi = [
        -1,
        1.5,
        NaN,
        Infinity,
        null,
        '',
        'abc',
        '1.5',
        '-1',
        Number.MAX_SAFE_INTEGER + 1
    ];

    for (const offset of valoriNonValidi) {
        const database = creaDatabaseLista();

        await assert.rejects(
            () => listaRassegne(database, { offset }),
            { code: 'INVALID_PAGINATION' }
        );

        await assert.rejects(
            () => listaAppuntamentiRassegna(
                database,
                1,
                { offset }
            ),
            { code: 'INVALID_PAGINATION' }
        );

        assert.equal(database.chiamate.length, 0);
    }
});
// ============================================================
// TEST AGGIUNTIVI - ESTRATTORE RASSEGNE V1
// ============================================================

test('appuntamenti: SCARTATO conserva tutti i dati durante una nuova scansione', async () => {
    const originale = {
        id: 10,
        rassegna_id: 1,
        riferimento_esterno: 'evento-scartato',
        titolo: 'Evento scartato manualmente',
        descrizione: 'Descrizione amministrativa',
        luogo_nome: 'Lecce',
        comune: 'Lecce',
        stato: 'SCARTATO',
        confidence: 90,
        payload: { origine: 'admin' }
    };

    const f = fixture({ appointment: originale });

    const result = await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-scartato',
        titolo: 'Evento riproposto dall’estrattore',
        descrizione: 'Nuova descrizione',
        luogo_nome: 'Altro luogo',
        comune: 'Surbo',
        confidence: 50,
        stato: 'CANDIDATO',
        payload: { origine: 'estrattore' }
    });

    assert.equal(result.stato, 'SCARTATO');
    assert.equal(result.titolo, 'Evento scartato manualmente');
    assert.equal(result.descrizione, 'Descrizione amministrativa');
    assert.equal(result.luogo_nome, 'Lecce');
    assert.equal(result.comune, 'Lecce');
    assert.equal(result.confidence, 90);
    assert.deepEqual(result.payload, { origine: 'admin' });
});

test('appuntamenti: i campi opzionali vuoti non devono cancellare quelli esistenti', async () => {
    const f = fixture();

    await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-preserva',
        titolo: 'Titolo aggiornato',
        descrizione: '',
        data_inizio: '',
        data_fine: null,
        luogo_nome: ' ',
        indirizzo: null,
        comune: '',
        categoria: null,
        hash_contenuto: '',
        confidence: null,
        payload: null
    });

    const query = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegna_appuntamenti')
    );

    assert.ok(query);

    for (const index of [6, 7, 8, 9, 10, 11, 12, 15]) {
        assert.equal(query.params[index], null);
    }

    assert.equal(query.params[18], false);
    assert.equal(query.params[19], false);

    assert.match(query.sql, /COALESCE\(\s*EXCLUDED\.descrizione/);
    assert.match(query.sql, /COALESCE\(\s*EXCLUDED\.data_inizio/);
    assert.match(query.sql, /COALESCE\(\s*EXCLUDED\.luogo_nome/);
    assert.match(query.sql, /COALESCE\(\s*EXCLUDED\.hash_contenuto/);
});

test('appuntamenti: confidence non fornita conserva il valore precedente', async () => {
    const f = fixture();

    await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-confidence',
        titolo: 'Concerto',
        stato: 'CANDIDATO'
    });

    const query = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegna_appuntamenti')
    );

    assert.equal(query.params[13], 50);
    assert.equal(query.params[18], false);
    assert.match(
        query.sql,
        /WHEN \$19::boolean\s+THEN EXCLUDED\.confidence/
    );
});

test('appuntamenti: payload vuoto esplicito è diverso da payload omesso', async () => {
    const f = fixture();

    await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-payload',
        titolo: 'Concerto',
        payload: {}
    });

    const query = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegna_appuntamenti')
    );

    assert.equal(query.params[16], '{}');
    assert.equal(query.params[19], true);
});

test('appuntamenti: payload omesso non sovrascrive il precedente', async () => {
    const f = fixture();

    await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-payload-omesso',
        titolo: 'Concerto'
    });

    const query = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegna_appuntamenti')
    );

    assert.equal(query.params[16], '{}');
    assert.equal(query.params[19], false);

    assert.match(
        query.sql,
        /WHEN \$20::boolean\s+THEN EXCLUDED\.payload/
    );
});

test('input: rifiuta null e array nei metodi che ricevono oggetti', async () => {
    const operazioni = [
        input => creaRassegna(fixture().pool, input),
        input => registraFonteRassegna(fixture().pool, input),
        input => registraVersioneRassegna(fixture().pool, input),
        input => upsertAppuntamentoRassegna(fixture().pool, input)
    ];

    for (const operazione of operazioni) {
        for (const input of [null, [], 'test', 123]) {
            await assert.rejects(
                operazione(input),
                error => error.code === 'INVALID_INPUT'
            );
        }
    }
});

test('JSON: rifiuta metadata con valori undefined', async () => {
    const f = fixture();

    await assert.rejects(
        creaRassegna(
            f.pool,
            inputRassegna({
                metadata: {
                    origine: undefined
                }
            })
        ),
        error => error.code === 'INVALID_INPUT'
    );

    assert.equal(f.state.queries.length, 0);
});

test('JSON: rifiuta metadata con NaN e Infinity', async () => {
    for (const valore of [NaN, Infinity, -Infinity]) {
        const f = fixture();

        await assert.rejects(
            creaRassegna(
                f.pool,
                inputRassegna({
                    metadata: { valore }
                })
            ),
            error => error.code === 'INVALID_INPUT'
        );

        assert.equal(f.state.queries.length, 0);
    }
});

test('JSON: rifiuta riferimenti circolari', async () => {
    const f = fixture();

    const metadata = {};
    metadata.self = metadata;

    await assert.rejects(
        creaRassegna(
            f.pool,
            inputRassegna({ metadata })
        ),
        error => error.code === 'INVALID_INPUT'
    );

    assert.equal(f.state.queries.length, 0);
});

test('JSON: rifiuta Date e oggetti con prototipo non JSON', async () => {
    const f = fixture();

    await assert.rejects(
        creaRassegna(
            f.pool,
            inputRassegna({
                metadata: {
                    data: new Date('2027-01-01T00:00:00.000Z')
                }
            })
        ),
        error => error.code === 'INVALID_INPUT'
    );

    assert.equal(f.state.queries.length, 0);
});

test('JSON: rifiuta array come oggetto principale del payload', async () => {
    const f = fixture();

    await assert.rejects(
        upsertAppuntamentoRassegna(f.pool, {
            rassegna_id: 1,
            riferimento_esterno: 'evento-array',
            titolo: 'Concerto',
            payload: []
        }),
        error => error.code === 'INVALID_INPUT'
    );

    assert.equal(f.state.queries.length, 0);
});

test('JSON: rifiuta BigInt nei contenuti della versione', async () => {
    const f = fixture();

    await assert.rejects(
        registraVersioneRassegna(f.pool, {
            rassegna_id: 1,
            contenuto: {
                valore: BigInt(123)
            }
        }),
        error => error.code === 'INVALID_INPUT'
    );

    assert.equal(f.state.queries.length, 0);
});

test('date appuntamenti: accetta timestamp ISO con Z', async () => {
    const f = fixture();

    await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-data-z',
        titolo: 'Concerto',
        data_inizio: '2027-07-10T20:30:00Z'
    });

    const query = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegna_appuntamenti')
    );

    assert.equal(query.params[7], '2027-07-10T20:30:00Z');
});

test('date appuntamenti: accetta timestamp ISO con offset', async () => {
    const f = fixture();

    await upsertAppuntamentoRassegna(f.pool, {
        rassegna_id: 1,
        riferimento_esterno: 'evento-data-offset',
        titolo: 'Concerto',
        data_inizio: '2027-07-10T20:30:00+02:00'
    });

    const query = f.state.queries.find(q =>
        q.sql.includes('INSERT INTO public.event_rassegna_appuntamenti')
    );

    assert.equal(query.params[7], '2027-07-10T20:30:00+02:00');
});

test('date appuntamenti: rifiuta timestamp senza fuso orario', async () => {
    const f = fixture();

    await assert.rejects(
        upsertAppuntamentoRassegna(f.pool, {
            rassegna_id: 1,
            riferimento_esterno: 'evento-no-fuso',
            titolo: 'Concerto',
            data_inizio: '2027-07-10T20:30:00'
        }),
        error => error.code === 'INVALID_DATE'
    );

    assert.equal(f.state.queries.length, 0);
});

test('date appuntamenti: rifiuta date e orari impossibili', async () => {
    const valoriNonValidi = [
        '2027-02-30T20:30:00Z',
        '2027-13-10T20:30:00Z',
        '2027-07-10T25:30:00Z',
        '2027-07-10T20:70:00Z',
        '2027-07-10T20:30:70Z',
        '2027-07-10T20:30:00+15:00',
        '2027-07-10T20:30:00+14:30'
    ];

    for (const data of valoriNonValidi) {
        const f = fixture();

        await assert.rejects(
            upsertAppuntamentoRassegna(f.pool, {
                rassegna_id: 1,
                riferimento_esterno: 'evento-data-errata',
                titolo: 'Concerto',
                data_inizio: data
            }),
            error => error.code === 'INVALID_DATE',
            `Data non valida accettata: ${data}`
        );

        assert.equal(f.state.queries.length, 0);
    }
});

test('date appuntamenti: rifiuta data finale precedente alla iniziale', async () => {
    const f = fixture();

    await assert.rejects(
        upsertAppuntamentoRassegna(f.pool, {
            rassegna_id: 1,
            riferimento_esterno: 'evento-intervallo',
            titolo: 'Concerto',
            data_inizio: '2027-07-10T20:00:00Z',
            data_fine: '2027-07-10T19:00:00Z'
        }),
        error => error.code === 'INVALID_DATE_RANGE'
    );

    assert.equal(f.state.queries.length, 0);
});

test('testi: rifiuta valori non testuali nei campi facoltativi', async () => {
    const casi = [
        { descrizione: 123 },
        { organizzatore: true },
        { categoria: [] }
    ];

    for (const extra of casi) {
        const f = fixture();

        await assert.rejects(
            creaRassegna(f.pool, inputRassegna(extra)),
            error => error.code === 'INVALID_INPUT'
        );

        assert.equal(f.state.queries.length, 0);
    }
});

test('testi: rifiuta categoria rassegna oltre 80 caratteri', async () => {
    const f = fixture();

    await assert.rejects(
        creaRassegna(
            f.pool,
            inputRassegna({
                categoria: 'A'.repeat(81)
            })
        ),
        error => error.code === 'INVALID_INPUT'
    );

    assert.equal(f.state.queries.length, 0);
});

test('liste rassegne: applica filtro Comune e stato', async () => {
    const database = creaDatabaseLista();

    await listaRassegne(database, {
        codice_istat_comune: '075035',
        stato: 'ATTIVA'
    });

    assert.deepEqual(
        database.chiamate[0].params,
        ['075035', 'ATTIVA', 100, 0]
    );
});

test('liste rassegne: rifiuta codice ISTAT non valido', async () => {
    for (const codice of [
        '07503',
        '0750350',
        '072006',
        'abc',
        75035
    ]) {
        const database = creaDatabaseLista();

        await assert.rejects(
            listaRassegne(database, {
                codice_istat_comune: codice
            }),
            error => error.code === 'INVALID_TERRITORY'
        );

        assert.equal(database.chiamate.length, 0);
    }
});

test('liste rassegne: rifiuta stato non ammesso', async () => {
    const database = creaDatabaseLista();

    await assert.rejects(
        listaRassegne(database, {
            stato: 'PUBBLICATA'
        }),
        error => error.code === 'INVALID_STATUS'
    );

    assert.equal(database.chiamate.length, 0);
});

test('liste appuntamenti: applica filtro stato', async () => {
    const database = creaDatabaseLista();

    await listaAppuntamentiRassegna(database, 1, {
        stato: 'SCARTATO'
    });

    assert.deepEqual(
        database.chiamate[0].params,
        [1, 'SCARTATO', 200, 0]
    );
});

test('liste appuntamenti: rifiuta stato non ammesso', async () => {
    const database = creaDatabaseLista();

    await assert.rejects(
        listaAppuntamentiRassegna(database, 1, {
            stato: 'PUBBLICATO'
        }),
        error => error.code === 'INVALID_STATUS'
    );

    assert.equal(database.chiamate.length, 0);
});

test('liste: rifiuta opzioni non oggetto', async () => {
    for (const options of [null, [], 'test', 123]) {
        const database = creaDatabaseLista();

        await assert.rejects(
            listaRassegne(database, options),
            error => error.code === 'INVALID_INPUT'
        );

        assert.equal(database.chiamate.length, 0);
    }
});
for (const statoProtetto of ['APPROVATO', 'IMPORTATO']) {
    test(`appuntamenti: ${statoProtetto} conserva i dati durante una nuova scansione`, async () => {
        const originale = {
            id: 20,
            rassegna_id: 1,
            riferimento_esterno: `evento-${statoProtetto.toLowerCase()}`,
            titolo: `Titolo originale ${statoProtetto}`,
            descrizione: 'Descrizione originale',
            luogo_nome: 'Piazza del Duomo',
            comune: 'Lecce',
            stato: statoProtetto,
            confidence: 95,
            payload: { origine: 'admin' }
        };

        const f = fixture({ appointment: originale });

        const result = await upsertAppuntamentoRassegna(f.pool, {
            rassegna_id: 1,
            riferimento_esterno: originale.riferimento_esterno,
            titolo: 'Titolo modificato dall’estrattore',
            descrizione: 'Nuova descrizione',
            luogo_nome: 'Altro luogo',
            comune: 'Surbo',
            confidence: 50,
            stato: 'CANDIDATO',
            payload: { origine: 'estrattore' }
        });

        assert.equal(result.stato, statoProtetto);
        assert.equal(result.titolo, originale.titolo);
        assert.equal(result.descrizione, originale.descrizione);
        assert.equal(result.luogo_nome, originale.luogo_nome);
        assert.equal(result.comune, originale.comune);
        assert.equal(result.confidence, 95);
        assert.deepEqual(result.payload, { origine: 'admin' });

        assert.equal(result.ultima_rilevazione_il, 'AGGIORNATA');
        assert.equal(result.updated_at, 'AGGIORNATO');
        assert.equal(f.state.queries.at(-1).sql, 'COMMIT');
    });
}