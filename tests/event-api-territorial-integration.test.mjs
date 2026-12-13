import {
    estraiEventiFonteWeb,
    discoverEventSources
} from '../services/eventi/sources/event-source-discovery.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createClient } from 'redis';

import {
    createDynamicRenderQueue
} from '../services/eventi/event-dynamic-render-queue.service.js';

import {
    createDynamicDiscoveryBridge
} from '../services/eventi/event-dynamic-discovery-bridge.service.js';

import {
    createDynamicAutoEnqueue
} from '../services/eventi/event-dynamic-auto-enqueue.service.js';

import {
    renderRoutedPage
} from '../services/eventi/event-dynamic-render.service.js';

import {
    processRenderJob
} from '../workers/event-dynamic-render.worker.js';

const REDIS_URL = 'redis://127.0.0.1:6385';

const TERRITORIES = [
    {
        city: 'Lecce',
        fragment: 'comune-8',
        code: '78887',
        firstId: 100
    },
    {
        city: 'Brindisi',
        fragment: 'comune-7',
        code: '78886',
        firstId: 200
    },
    {
        city: 'Taranto',
        fragment: 'comune-6',
        code: '78885',
        firstId: 300
    }
];

test(
    'Territorial API profiles end-to-end',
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

        const HOST =
            `test-${suffix}.example.org`;

        const PAGE =
            `https://${HOST}/eventi/`;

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

        const territoryMap =
            Object.fromEntries(
                TERRITORIES.map(item => [
                    item.fragment,
                    item.code
                ])
            );

        const HTML = `
<!DOCTYPE html>
<html>
<head>
    <title>Eventi territoriali</title>
</head>
<body>
    <div id="app"></div>
    <noscript>Enable JavaScript</noscript>
    <script>
        const territories =
            ${JSON.stringify(territoryMap)};

        const fragment =
            location.hash.substring(1);

        const code = territories[fragment];

        if (code) {
            fetch('/api/eventi?app_code=' + code)
                .then(response => response.json())
                .then(payload => {
                    document.getElementById('app')
                        .textContent = payload.data
                        .map(event => event.nome)
                        .join(' | ');
                });
        }
    </script>
</body>
</html>
`;

        const fixtures = new Map(
            TERRITORIES.map(territory => [
                territory.code,
                {
                    data: [
                        {
                            id: territory.firstId + 1,
                            nome: 'Concerto ' + territory.city,
                            inizio: '20-12-2030 21:00'
                        },
                        {
                            id: territory.firstId + 2,
                            nome: 'Festival ' + territory.city,
                            inizio: '21-12-2030 18:00'
                        },
                        {
                            id: territory.firstId + 3,
                            nome: 'Teatro ' + territory.city,
                            inizio: '22-12-2030 20:00'
                        }
                    ],
                    meta: {
                        current_page: 1,
                        last_page: 1,
                        total: 3
                    }
                }
            ])
        );

        const requests = [];

        const network = {

            async read(url, options) {

                assert.equal(options.method, 'GET');

                requests.push(url);

                const parsed = new URL(url);

                assert.equal(
                    parsed.hostname,
                    HOST
                );

                if (url === PAGE) {

                    return {
                        url,
                        status: 200,
                        contentType: 'text/html',
                        body: Buffer.from(HTML)
                    };

                }

                if (
                    parsed.pathname === '/api/eventi'
                ) {

                    const code =
                        parsed.searchParams.get(
                            'app_code'
                        );

                    assert.ok(
                        fixtures.has(code),
                        'UNKNOWN_TERRITORY'
                    );

                    assert.equal(
                        url,
                        `https://${HOST}/api/eventi?app_code=${code}`
                    );

                    return {
                        url,
                        status: 200,
                        contentType: 'application/json',
                        body: Buffer.from(
                            JSON.stringify(
                                fixtures.get(code)
                            )
                        )
                    };

                }

                throw new Error(
                    'UNEXPECTED_NETWORK_REQUEST'
                );

            }

        };

        let db;
        let transactionStarted = false;
        let sourceId;

        const jobs = new Map();
        const candidates = new Map();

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
                    allowedHosts: [HOST],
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
                            url.hostname === HOST &&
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
                            HOST
                    }
                });

            const inspect = territory =>
                auto.inspect({
                    url:
                        PAGE + '#' + territory.fragment,
                    html: HTML,
                    eventCount: 0
                });

            await t.test(
                'registers one shared territorial source',
                async () => {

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
                            'Territorial integration test',
                            HOST
                        ]);

                    sourceId = source.id;

                    assert.match(
                        sourceId,
                        /^[1-9][0-9]*$/
                    );

                }
            );

            await t.test(
                'creates three independent Redis jobs',
                async () => {

                    for (
                        const territory of TERRITORIES
                    ) {

                        const result =
                            await inspect(territory);

                        assert.equal(
                            result.status,
                            'PENDING'
                        );

                        assert.equal(
                            result.sourceId,
                            sourceId
                        );

                        assert.match(
                            result.jobId,
                            /^[a-f0-9]{64}$/
                        );

                        jobs.set(
                            territory.code,
                            result.jobId
                        );

                        const job =
                            await queue.get(result.jobId);

                        assert.equal(
                            job.state,
                            'PENDING'
                        );

                    }

                    assert.equal(
                        new Set(jobs.values()).size,
                        3
                    );

                }
            );

            await t.test(
                'repeated navigation reuses territorial jobs',
                async () => {

                    for (
                        const territory of TERRITORIES
                    ) {

                        const result =
                            await inspect(territory);

                        assert.equal(
                            result.status,
                            'PENDING'
                        );

                        assert.equal(
                            result.jobId,
                            jobs.get(territory.code)
                        );

                    }

                }
            );

            await t.test(
                'Chromium renders all three territorial pages',
                async () => {

                    const renderedUrls = new Set();

                    for (
                        let i = 0;
                        i < TERRITORIES.length;
                        i++
                    ) {

                        const processed =
                            await processRenderJob(
                                queue,
                                async requestedUrl => {

                                    const territory =
                                        TERRITORIES.find(
                                            item =>
                                                requestedUrl ===
                                                PAGE + '#' +
                                                item.fragment
                                        );

                                    assert.ok(
                                        territory,
                                        'UNKNOWN_NAVIGATION_URL'
                                    );

                                    assert.equal(
                                        renderedUrls.has(
                                            requestedUrl
                                        ),
                                        false
                                    );

                                    renderedUrls.add(
                                        requestedUrl
                                    );

                                    return renderRoutedPage(
                                        requestedUrl,
                                        {
                                            network,
                                            apiCaptureHosts:
                                                [HOST],
                                            timeout: 15000
                                        }
                                    );

                                },
                                {
                                    heartbeatMs: 200
                                }
                            );

                        assert.equal(
                            processed,
                            true
                        );

                    }

                    assert.equal(
                        renderedUrls.size,
                        3
                    );

                    assert.equal(
                        await queue.claim(),
                        null
                    );

                }
            );

            await t.test(
                'captures three distinct territorial API URLs',
                async () => {

                    const apiRequests =
                        requests.filter(value =>
                            new URL(value).pathname ===
                            '/api/eventi'
                        );

                    assert.equal(
                        apiRequests.length,
                        3
                    );

                    const observedCodes =
                        apiRequests.map(value =>
                            new URL(value)
                                .searchParams.get(
                                    'app_code'
                                )
                        ).sort();

                    assert.deepEqual(
                        observedCodes,
                        TERRITORIES.map(
                            item => item.code
                        ).sort()
                    );

                    const documentRequests =
                        requests.filter(value =>
                            new URL(value).pathname ===
                            '/eventi/'
                        );

                    assert.equal(
                        documentRequests.length,
                        3
                    );

                    assert.ok(
                        documentRequests.every(
                            value => value === PAGE
                        )
                    );

                }
            );

            await t.test(
                'cached HTML contains only its own territory',
                async () => {

                    for (
                        const territory of TERRITORIES
                    ) {

                        const job =
                            await queue.get(
                                jobs.get(territory.code)
                            );

                        assert.equal(
                            job.state,
                            'COMPLETED'
                        );

                        assert.ok(
                            job.html.includes(
                                'Concerto ' +
                                territory.city
                            )
                        );

                        for (
                            const other of TERRITORIES
                        ) {

                            if (
                                other.code ===
                                territory.code
                            ) {
                                continue;
                            }

                            assert.equal(
                                job.html.includes(
                                    'Concerto ' +
                                    other.city
                                ),
                                false
                            );

                        }

                        assert.equal(
                            job.apiCandidates.length,
                            1
                        );

                    }

                }
            );

            await t.test(
                'recovers each authorized territorial candidate',
                async () => {

                    for (
                        const territory of TERRITORIES
                    ) {

                        const result =
                            await inspect(territory);

                        assert.equal(
                            result.status,
                            'COMPLETED'
                        );

                        assert.equal(
                            result.jobId,
                            jobs.get(territory.code)
                        );

                        assert.equal(
                            result.sourceId,
                            sourceId
                        );

                        assert.equal(
                            result.apiRecovery?.status,
                            'COMPLETED'
                        );

                        assert.equal(
                            result.apiCandidates.length,
                            1
                        );

                        const candidate =
                            result.apiCandidates[0];

                        assert.equal(
                            candidate.sourceId,
                            sourceId
                        );

                        assert.equal(
                            candidate.sourceHostname,
                            HOST
                        );

                        assert.equal(
                            candidate.requiresApproval,
                            true
                        );

                        assert.equal(
                            candidate.sampleCount,
                            3
                        );

                        assert.equal(
                            new URL(candidate.profileUrl)
                                .searchParams.get(
                                    'app_code'
                                ),
                            territory.code
                        );

                        assert.ok(
                            result.html.includes(
                                'Festival ' +
                                territory.city
                            )
                        );

                        candidates.set(
                            territory.code,
                            candidate
                        );

                    }

                }
            );

            await t.test(
                'territorial profile identities remain distinct',
                async () => {

                    assert.equal(
                        candidates.size,
                        3
                    );

                    const profileUrls =
                        [...candidates.values()].map(
                            candidate =>
                                candidate.profileUrl
                        );

                    assert.equal(
                        new Set(profileUrls).size,
                        3
                    );

                    const endpoints =
                        profileUrls.map(value => {

                            const url = new URL(value);

                            return (
                                url.origin +
                                url.pathname
                            );

                        });

                    assert.equal(
                        new Set(endpoints).size,
                        1
                    );

                    assert.equal(
                        endpoints[0],
                        `https://${HOST}/api/eventi`
                    );

                }
            );

            await t.test(
                'cached profiles are recovered without rendering again',
                async () => {

                    const requestCount =
                        requests.length;

                    for (
                        const territory of TERRITORIES
                    ) {

                        const result =
                            await inspect(territory);

                        assert.equal(
                            result.status,
                            'COMPLETED'
                        );

                        assert.equal(
                            result.jobId,
                            jobs.get(territory.code)
                        );

                        assert.equal(
                            result.apiCandidates[0]
                                .profileUrl,
                            candidates.get(
                                territory.code
                            ).profileUrl
                        );

                    }

                    assert.equal(
                        requests.length,
                        requestCount
                    );

                    assert.equal(
                        await queue.claim(),
                        null
                    );

                }
            );

            await t.test(
                'source revocation blocks all territorial profiles',
                async () => {

                    await db.query(`
                        UPDATE public.event_image_sources
                        SET discovery_abilitata = false
                        WHERE id = $1
                    `, [sourceId]);

                    try {

                        for (
                            const territory of TERRITORIES
                        ) {

                            const result =
                                await inspect(territory);

                            assert.equal(
                                result.status,
                                'SOURCE_DISABLED'
                            );

                            assert.equal(
                                result.html,
                                null
                            );

                            assert.equal(
                                result.jobId,
                                null
                            );

                            assert.deepEqual(
                                result.apiCandidates,
                                []
                            );

                        }

                    } finally {

                        await db.query(`
                            UPDATE public.event_image_sources
                            SET discovery_abilitata = true
                            WHERE id = $1
                        `, [sourceId]);

                    }

                }
            );

            await t.test(
                'reactivation restores all territorial profiles',
                async () => {

                    for (
                        const territory of TERRITORIES
                    ) {

                        const result =
                            await inspect(territory);

                        assert.equal(
                            result.status,
                            'COMPLETED'
                        );

                        assert.equal(
                            result.jobId,
                            jobs.get(territory.code)
                        );

                        assert.equal(
                            result.apiCandidates.length,
                            1
                        );

                        assert.equal(
                            result.apiCandidates[0]
                                .profileUrl,
                            candidates.get(
                                territory.code
                            ).profileUrl
                        );

                    }

                }
            );
const discoveryNetwork = ({ domains }) => {

    assert.ok(domains.has(HOST));

    return {
        async readPage(url) {
            assert.equal(url, PAGE);
            return HTML;
        }
    };

};

const territorialUrls = TERRITORIES.map(
    territory => PAGE + '#' + territory.fragment
);

await t.test(
    'source extraction aggregates three real territorial candidates',
    async () => {

        const result = await estraiEventiFonteWeb(
            HOST,
            territorialUrls,
            {
                network: discoveryNetwork,
                dynamicEnqueue: auto,
                includeApiCandidates: true
            }
        );

        assert.equal(result.apiCandidates.length, 3);

        assert.equal(
            result.apiDiagnostics.retainedProfiles,
            3
        );

        assert.equal(
            result.apiDiagnostics.retainedBytes,
            Buffer.byteLength(
                JSON.stringify(result.apiCandidates),
                'utf8'
            )
        );

        assert.ok(
            result.apiDiagnostics.retainedBytes <= 65536
        );

        assert.deepEqual(
            result.apiCandidates.map(candidate =>
                new URL(candidate.profileUrl)
                    .searchParams.get('app_code')
            ).sort(),
            TERRITORIES.map(item => item.code).sort()
        );

        assert.ok(
            result.apiCandidates.every(candidate =>
                candidate.sourceId === sourceId &&
                candidate.sourceHostname === HOST &&
                candidate.requiresApproval === true
            )
        );

        assert.equal(
            result.apiDiagnostics.reviewProfiles,
            0
        );

        assert.equal(
            result.apiDiagnostics.recoveryErrors,
            0
        );

        assert.equal(result.pagine.length, 3);

        assert.ok(
            result.pagine.every(page =>
                page.rendering?.stato === 'COMPLETED'
            )
        );

        // API candidates must not become events.
        assert.equal(result.schede.length, 0);

    }
);

await t.test(
    'Brave discovery aggregates real cached territorial candidates',
    async () => {

        const fetchWeb = async url => {

            assert.equal(
                new URL(url).hostname,
                'api.search.brave.com'
            );

            return {
                ok: true,
                async json() {
                    return {
                        web: {
                            results: TERRITORIES.map(item => ({
                                url: PAGE + '#' + item.fragment,
                                title: 'Calendario eventi ' + item.city,
                                description: 'Programma eventi territoriali'
                            }))
                        }
                    };
                }
            };

        };

        const sources = await discoverEventSources(
            'eventi territoriali',
            {
                db,
                key: 'test-key',
                fetchWeb,
                network: discoveryNetwork,
                dynamicEnqueue: auto,
                includeApiCandidates: true,
                budget: {
                    maxDomains: 1,
                    maxAnalyzed: 1,
                    maxRequests: 1,
                    maxPages: 3
                }
            }
        );

        assert.equal(sources.length, 1);

        const source = sources[0];

        assert.equal(source.dominio, HOST);
        assert.equal(source.censita, true);
        assert.equal(source.apiCandidates.length, 3);

        assert.equal(
            new Set(
                source.apiCandidates.map(
                    candidate => candidate.profileUrl
                )
            ).size,
            3
        );

        assert.equal(
            source.apiDiagnostics.retainedProfiles,
            3
        );

        assert.ok(
            source.apiDiagnostics.retainedBytes <= 65536
        );

        assert.equal(
            source.apiDiagnostics.recoveryErrors,
            0
        );

        assert.equal(source.schede.length, 0);

    }
);

await t.test(
    'default extraction does not expose API metadata',
    async () => {

        const result = await estraiEventiFonteWeb(
            HOST,
            territorialUrls,
            {
                network: discoveryNetwork,
                dynamicEnqueue: auto
            }
        );

        assert.equal(result.apiCandidates, undefined);
        assert.equal(result.apiDiagnostics, undefined);
        assert.equal(result.pagine.length, 3);

        assert.ok(
            result.pagine.every(page =>
                page.rendering?.stato === 'COMPLETED'
            )
        );

    }
);
            await t.test(
                'territorial recovery does not persist API profiles',
                async () => {

                    const { rows: [result] } =
                        await db.query(`
                            SELECT COUNT(*)::integer AS total
                            FROM public.event_api_profiles
                            WHERE source_id = $1
                        `, [sourceId]);

                    assert.equal(
                        result.total,
                        0
                    );

                }
            );

            await db.query('ROLLBACK');

            transactionStarted = false;

            await t.test(
                'rollback removes territorial test source',
                async () => {

                    const { rows: [result] } =
                        await db.query(`
                            SELECT COUNT(*)::integer AS total
                            FROM public.event_image_sources
                            WHERE dominio = $1
                        `, [HOST]);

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
