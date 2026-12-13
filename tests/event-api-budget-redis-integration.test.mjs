import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createClient } from 'redis';

import {
    createDynamicRenderQueue,
    serializeCandidates
} from '../services/eventi/event-dynamic-render-queue.service.js';

import {
    createDynamicDiscoveryBridge
} from '../services/eventi/event-dynamic-discovery-bridge.service.js';

import {
    createDynamicAutoEnqueue
} from '../services/eventi/event-dynamic-auto-enqueue.service.js';

import {
    estraiEventiFonteWeb,
    discoverEventSources
} from '../services/eventi/sources/event-source-discovery.js';

const REDIS_URL = 'redis://127.0.0.1:6385';

const SHELL = `
<html>
<body>
    <div id="app"></div>
    <noscript>Enable JavaScript</noscript>
    <script src="/app.js"></script>
</body>
</html>
`;

function bytes(value) {
    return Buffer.byteLength(
        JSON.stringify(value),
        'utf8'
    );
}

function candidate(host, id, overrides = {}) {

    return {
        url: `https://${host}/api/eventi?app_code=${78800 + id}`,
        sampleCount: 15,
        score: 0.85,
        imageCoverage: 0.8,
        path: ['data'],
        fieldMapping: {
            arrayPath: ['data'],
            fields: {
                externalId: ['id'],
                title: ['nome'],
                start: ['inizio']
            }
        },
        imageMapping: {
            paths: [['card_images']]
        },
        paginationConfig: {
            mode: 'unverified'
        },
        requiresApproval: true,
        ...overrides
    };

}

function largeCandidate(host, id) {

    const path = Array.from(
        { length: 12 },
        (_, index) =>
            'field_' + index + '_' + 'x'.repeat(65)
    );

    return candidate(host, id, {
        fieldMapping: {
            arrayPath: ['data'],
            fields: {
                externalId: path,
                title: path,
                start: path,
                end: path,
                venue: path,
                city: path,
                address: path,
                latitude: path,
                longitude: path,
                description: path,
                category: path
            }
        }
    });

}

function boundedBatch(items) {

    const selected = [];

    for (const item of items) {

        if (selected.length >= 30) break;

        try {

            serializeCandidates([
                ...selected,
                item
            ]);

            selected.push(item);

        } catch (error) {

            if (
                error.message !==
                'RENDER_CANDIDATES_TOO_LARGE'
            ) {
                throw error;
            }

            break;

        }

    }

    assert.ok(selected.length > 0);

    return selected;

}

function renderedHtml(host) {

    const event = {
        '@context': 'https://schema.org',
        '@type': 'Event',
        name: 'Concerto Lecce',
        startDate: '2099-12-20T21:00:00',
        url: `https://${host}/eventi/concerto`
    };

    return `
<html>
<body>
    <h1>Concerto Lecce</h1>
    <script type="application/ld+json">
        ${JSON.stringify(event)}
    </script>
</body>
</html>
`;

}

test(
    'Redis PostgreSQL Discovery API budget integration',
    { timeout: 90000 },
    async t => {

        const password =
            process.env.EVENT_API_TEST_PASSWORD;

        assert.ok(
            password,
            'EVENT_API_TEST_PASSWORD_REQUIRED'
        );

        assert.equal(
            process.env.EVENT_RENDER_TEST_REDIS_URL,
            REDIS_URL
        );

        const suffix = randomUUID();

        const hosts = Array.from(
            { length: 8 },
            (_, index) =>
                `source${index + 1}-${suffix}.example.org`
        );

        const HOST = hosts[0];

        const prefix =
            `turentu:event-render:test:${suffix}`;

        const pool = new pg.Pool({
            host: '127.0.0.1',
            port: 5432,
            database: 'turentu_api_test',
            user: 'turentu_api_tester',
            password,
            ssl: false,
            max: 2,
            connectionTimeoutMillis: 5000,
            statement_timeout: 5000
        });

        const redis = createClient({
            url: REDIS_URL,
            socket: {
                connectTimeout: 5000,
                reconnectStrategy: false
            }
        });

        redis.on('error', error => {
            console.error(error.message);
        });

        const sourceIds = new Map();

        let db;
        let transactionStarted = false;

        try {

            db = await pool.connect();

            const { rows: [identity] } =
                await db.query(`
                    SELECT
                        current_database() AS database,
                        current_user AS username,
                        host(inet_server_addr()) AS address
                `);

            assert.equal(
                identity.database,
                'turentu_api_test'
            );

            assert.equal(
                identity.username,
                'turentu_api_tester'
            );

            assert.equal(
                identity.address,
                '127.0.0.1'
            );

            await db.query('BEGIN');

            transactionStarted = true;

            await redis.connect();

            const queue =
                createDynamicRenderQueue(
                    redis,
                    {
                        prefix,
                        enabled: true
                    }
                );

            const bridge =
                createDynamicDiscoveryBridge({
                    redis,
                    enabled: true,
                    allowedHosts: hosts,
                    prefix,
                    timeoutMs: 2000
                });

            const backend = {
                ...bridge,

                isAllowed(value) {

                    try {

                        const url = new URL(value);

                        return (
                            url.protocol === 'https:' &&
                            hosts.includes(url.hostname) &&
                            !url.username &&
                            !url.password &&
                            !url.port
                        );

                    } catch {

                        return false;

                    }

                },

                diagnostics() {

                    return {
                        enabled: true,
                        availability:
                            bridge.availability()
                    };

                }
            };

            const auto =
                createDynamicAutoEnqueue({
                    db,
                    redis,
                    backend,
                    env: {
                        EVENT_DYNAMIC_RENDER_ENABLED:
                            'true',
                        EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS:
                            hosts.join(',')
                    }
                });

            const network = ({ domains }) => ({
                async readPage(value) {

                    const url = new URL(value);

                    assert.ok(
                        domains.has(url.hostname)
                    );

                    // Only seeded calendar pages require rendering.
                    // Detail links must not create unrelated pending jobs.
                    return url.pathname === '/calendario/'
                        ? SHELL
                        : '<html><body>Informazioni evento</body></html>';

                }
            });

            async function seedJob(
                host,
                fragment,
                items
            ) {

                const url =
                    `https://${host}/calendario/#${fragment}`;

                const pending = await auto.inspect({
                    url,
                    html: SHELL,
                    eventCount: 0
                });

                assert.equal(
                    pending.status,
                    'PENDING'
                );

                assert.equal(
                    pending.sourceId,
                    sourceIds.get(host)
                );

                const claimed = await queue.claim();
                assert.ok(claimed, 'EXPECTED_PENDING_RENDER_JOB');
                assert.equal(claimed.id, pending.jobId,
                    `Unexpected pending job: ${claimed.url}`);
                assert.equal(claimed.url, url);
                assert.equal(claimed.state, 'RUNNING');
                assert.ok(claimed.token);
                await queue.complete(claimed.id, claimed.token,
                    renderedHtml(host), items);

                const job =
                    await queue.get(pending.jobId);

                assert.equal(
                    job.state,
                    'COMPLETED'
                );

                assert.equal(
                    job.apiCandidates.length,
                    items.length
                );

                assert.ok(
                    job.apiCandidates.every(
                        item =>
                            item.requiresApproval === true &&
                            !Object.hasOwn(item, 'sourceId') &&
                            !Object.hasOwn(item, 'sourceHostname')
                    )
                );

                return url;

            }

            async function extract(host, urls) {

                return estraiEventiFonteWeb(
                    host,
                    urls,
                    {
                        network,
                        dynamicEnqueue: auto,
                        includeApiCandidates: true
                    }
                );

            }

            async function discover(urls) {

                const results = urls.map(url => ({
                    url,
                    title: 'Calendario eventi Lecce',
                    description: 'Concerti e manifestazioni Lecce'
                }));

                // Serialize authorization on the single transaction client.
                // Discovery still shares its real run budget across sources.
                let tail = Promise.resolve();
                const serializedAuto = {
                    inspect(args) {
                        const task = tail.then(() => auto.inspect(args));
                        tail = task.catch(() => {});
                        return task;
                    }
                };
                const sources = await discoverEventSources(
                    'eventi Lecce',
                    {
                        db,
                        key: 'test-key',
                        fetchWeb: async () => ({
                            ok: true,
                            async json() {
                                return {
                                    web: { results }
                                };
                            }
                        }),
                        network,
                        dynamicEnqueue: serializedAuto,
                        includeApiCandidates: true,
                        budget: {
                            maxDomains: 8,
                            maxAnalyzed: 8,
                            maxRequests: 1,
                            maxPages: 1
                        }
                    }
                );
                for (const source of sources) {
                    assert.ok(source.pagine.some(page =>
                        page.rendering?.stato === 'COMPLETED'),
                        `Missing completed rendering: ${source.dominio}`);
                }
                return sources;

            }

            function assertAssociation(source) {

                assert.ok(
                    source.apiCandidates.every(item =>
                        item.sourceId ===
                            sourceIds.get(source.dominio) &&
                        item.sourceHostname ===
                            source.dominio &&
                        item.requiresApproval === true
                    )
                );

            }

            await t.test(
                'registers eight authorized PostgreSQL sources',
                async () => {

                    for (const host of hosts) {

                        const { rows: [source] } =
                            await db.query(`
                                INSERT INTO
                                    public.event_image_sources (
                                        nome,
                                        dominio,
                                                           discovery_abilitata,
                                        download_abilitato
                                    )
                                VALUES ($1,$2,true,false)
                                RETURNING id::text AS id
                            `, [
                                'Redis budget integration',
                                host
                            ]);

                        sourceIds.set(
                            host,
                            source.id
                        );

                    }

                    assert.equal(
                        sourceIds.size,
                        8
                    );

                }
            );

            await t.test(
                'deduplicates cached profiles from distinct Redis jobs',
                async () => {

                    const first = await seedJob(
                        HOST,
                        'dedup-1',
                        [candidate(HOST, 1)]
                    );

                    const second = await seedJob(
                        HOST,
                        'dedup-2',
                        [candidate(HOST, 1)]
                    );

                    const result = await extract(
                        HOST,
                        [first, second]
                    );

                    assert.equal(
                        result.apiCandidates.length,
                        1
                    );

                    assert.equal(
                        result.apiDiagnostics.reviewProfiles,
                        0
                    );

                    assert.equal(
                        result.apiCandidates[0].sourceId,
                        sourceIds.get(HOST)
                    );

                    assert.equal(
                        result.schede.length,
                        1
                    );

                }
            );

            await t.test(
                'retains higher quality cached observation',
                async () => {

                    const first = await seedJob(
                        HOST,
                        'quality-1',
                        [
                            candidate(HOST, 2, {
                                score: 0.65
                            })
                        ]
                    );

                    const second = await seedJob(
                        HOST,
                        'quality-2',
                        [
                            candidate(HOST, 2, {
                                score: 0.99
                            })
                        ]
                    );

                    const result = await extract(
                        HOST,
                        [first, second]
                    );

                    assert.equal(
                        result.apiCandidates.length,
                        1
                    );

                    assert.equal(
                        result.apiCandidates[0].score,
                        0.99
                    );

                }
            );

            await t.test(
                'detects mapping conflicts across real Redis jobs',
                async () => {

                    const first = await seedJob(
                        HOST,
                        'conflict-1',
                        [candidate(HOST, 3)]
                    );

                    const second = await seedJob(
                        HOST,
                        'conflict-2',
                        [
                            candidate(HOST, 3, {
                                score: 0.99,
                                fieldMapping: {
                                    arrayPath: ['data'],
                                    fields: {
                                        externalId: ['id'],
                                        title: ['titolo'],
                                        start: ['inizio']
                                    }
                                }
                            })
                        ]
                    );

                    const result = await extract(
                        HOST,
                        [first, second]
                    );

                    assert.equal(
                        result.apiCandidates.length,
                        1
                    );

                    assert.equal(
                        result.apiCandidates[0].requiresReview,
                        true
                    );

                    assert.equal(
                        result.apiDiagnostics.reviewProfiles,
                        1
                    );

                    assert.ok(
                        result.apiDiagnostics.conflictObservations > 0
                    );

                    assert.deepEqual(
                        result.apiCandidates[0]
                            .fieldMapping.fields.title,
                        ['titolo']
                    );

                }
            );

            await t.test(
                'enforces thirty profiles per source across cached jobs',
                async () => {

                    const first = await seedJob(
                        HOST,
                        'count-1',
                        Array.from(
                            { length: 30 },
                            (_, i) =>
                                candidate(HOST, i + 1)
                        )
                    );

                    const second = await seedJob(
                        HOST,
                        'count-2',
                        Array.from(
                            { length: 30 },
                            (_, i) =>
                                candidate(HOST, i + 31)
                        )
                    );

                    const result = await extract(
                        HOST,
                        [first, second]
                    );

                    assert.equal(
                        result.apiCandidates.length,
                        30
                    );

                    assert.ok(
                        result.apiDiagnostics.sourceBudgetExcluded > 0
                    );

                    assert.ok(
                        bytes(result.apiCandidates) <= 65536
                    );

                    assert.equal(
                        result.schede.length,
                        1
                    );

                }
            );

            await t.test(
                'enforces source byte budget across cached jobs',
                async () => {

                    const batch1 = boundedBatch(
                        Array.from(
                            { length: 30 },
                            (_, i) =>
                                largeCandidate(HOST, i + 1)
                        )
                    );

                    const batch2 = boundedBatch(
                        Array.from(
                            { length: 30 },
                            (_, i) =>
                                largeCandidate(HOST, i + 31)
                        )
                    );

                    const first = await seedJob(
                        HOST,
                        'bytes-1',
                        batch1
                    );

                    const second = await seedJob(
                        HOST,
                        'bytes-2',
                        batch2
                    );

                    const result = await extract(
                        HOST,
                        [first, second]
                    );

                    assert.ok(
                        result.apiCandidates.length > 0
                    );

                    assert.ok(
                        result.apiCandidates.length <
                            batch1.length + batch2.length
                    );

                    assert.ok(
                        bytes(result.apiCandidates) <= 65536
                    );

                    assert.equal(
                        result.apiDiagnostics.retainedBytes,
                        bytes(result.apiCandidates)
                    );

                    assert.equal(
                        result.schede.length,
                        1
                    );

                }
            );

            let globalCountSources = [];

            await t.test(
                'enforces global 120 profile budget with eight real sources',
                async () => {

                    const urls = [];

                    for (const host of hosts) {

                        urls.push(
                            await seedJob(
                                host,
                                'global-count',
                                Array.from(
                                    { length: 30 },
                                    (_, i) =>
                                        candidate(host, i + 1)
                                )
                            )
                        );

                    }

                    globalCountSources =
                        await discover(urls);

                    assert.equal(
                        globalCountSources.length,
                        8
                    );

                    const total =
                        globalCountSources.reduce(
                            (sum, source) =>
                                sum + source.apiCandidates.length,
                            0
                        );

                    assert.equal(total, 120);

                    for (
                        const source of globalCountSources
                    ) {

                        assertAssociation(source);

                        assert.ok(
                            source.apiCandidates.length <= 30
                        );

                        assert.ok(
                            bytes(source.apiCandidates) <= 65536
                        );

                        assert.equal(
                            source.apiDiagnostics.retainedProfiles,
                            source.apiCandidates.length
                        );

                    }

                    assert.ok(
                        globalCountSources.some(source =>
                            source.apiDiagnostics.rejectedUpdates > 0
                        )
                    );

                }
            );

            await t.test(
                'HTML extraction continues after global count exhaustion',
                async () => {

                    const exhausted =
                        globalCountSources.filter(source =>
                            source.apiDiagnostics.rejectedUpdates > 0
                        );

                    assert.ok(
                        exhausted.length > 0
                    );

                    assert.ok(
                        exhausted.every(source =>
                            source.schede.length > 0
                        )
                    );

                    assert.ok(
                        exhausted.every(source =>
                            source.schede.every(event =>
                                event.fonti_estrazione?.includes('RENDERED_HTML')
                            )
                        )
                    );

                }
            );

            await t.test(
                'enforces global serialized byte budget',
                async () => {

                    const urls = [];

                    for (const host of hosts) {

                        const batch = boundedBatch(
                            Array.from(
                                { length: 30 },
                                (_, i) =>
                                    largeCandidate(host, i + 1)
                            )
                        );

                        urls.push(
                            await seedJob(
                                host,
                                'global-bytes',
                                batch
                            )
                        );

                    }

                    const sources =
                        await discover(urls);

                    assert.equal(
                        sources.length,
                        8
                    );

                    const groups = sources
                        .map(source => source.apiCandidates)
                        .filter(items => items.length);

                    assert.ok(groups.length > 0);

                    assert.ok(
                        bytes(groups) <= 262144
                    );

                    assert.ok(
                        groups.every(items =>
                            bytes(items) <= 65536
                        )
                    );

                    assert.ok(
                        sources.some(source =>
                            source.apiDiagnostics.rejectedUpdates > 0
                        )
                    );

                    for (const source of sources) {

                        assertAssociation(source);

                        assert.equal(
                            source.apiDiagnostics.retainedBytes,
                            bytes(source.apiCandidates)
                        );

                        assert.ok(
                            source.schede.length > 0
                        );

                    }

                }
            );

            await t.test(
                'budget recovery never persists unapproved profiles',
                async () => {

                    const { rows: [result] } =
                        await db.query(`
                            SELECT COUNT(*)::integer AS total
                            FROM public.event_api_profiles
                            WHERE source_id = ANY($1::bigint[])
                        `, [
                            [...sourceIds.values()]
                        ]);

                    assert.equal(
                        result.total,
                        0
                    );

                    assert.equal(
                        await queue.claim(),
                        null
                    );

                }
            );

            await db.query('ROLLBACK');

            transactionStarted = false;

            await t.test(
                'rollback removes all eight test sources',
                async () => {

                    const { rows: [result] } =
                        await db.query(`
                            SELECT COUNT(*)::integer AS total
                            FROM public.event_image_sources
                            WHERE dominio = ANY($1::text[])
                        `, [hosts]);

                    assert.equal(
                        result.total,
                        0
                    );

                }
            );

        } finally {

            try {

                if (db) {

                    try {

                        if (transactionStarted) {
                            await db.query('ROLLBACK');
                        }

                    } finally {

                        db.release();

                    }

                }

            } finally {

                try {

                    await pool.end();

                } finally {

                    if (redis.isOpen) {

                        try {

                            if (redis.isReady) {

                                await redis.del(
                                    `${prefix}:jobs`
                                );

                            }

                        } finally {

                            await redis.quit();

                        }

                    }

                }

            }

        }

    }
);
