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

test(
    'PostgreSQL + Redis + Chromium + API authorization',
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

        const HOST = `test-${suffix}.example.org`;

        const PAGE = `https://${HOST}/eventi/`;

        const API =
            `https://${HOST}/api/eventi?app_code=78887`;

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
        fetch('/api/eventi?app_code=78887')
            .then(response => response.json())
            .then(payload => {
                document.getElementById('app')
                    .textContent = payload.data
                    .map(event => event.nome)
                    .join(' | ');
            });
    </script>
</body>
</html>
`;

        const FIXTURE = {
            data: [
                {
                    id: 101,
                    nome: 'Concerto di prova',
                    inizio: '20-12-2030 21:00'
                },
                {
                    id: 102,
                    nome: 'Festival di prova',
                    inizio: '21-12-2030 18:00'
                },
                {
                    id: 103,
                    nome: 'Teatro di prova',
                    inizio: '22-12-2030 20:00'
                }
            ],
            meta: {
                current_page: 1,
                last_page: 1,
                total: 3
            }
        };

        const network = {
            async read(url, options) {

                assert.equal(
                    options.method,
                    'GET'
                );

                if (url === PAGE) {
                    return {
                        url,
                        status: 200,
                        contentType: 'text/html',
                        body: Buffer.from(HTML)
                    };
                }

                if (url === API) {
                    return {
                        url,
                        status: 200,
                        contentType: 'application/json',
                        body: Buffer.from(
                            JSON.stringify(FIXTURE)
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
        let jobId;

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

            const queue = createDynamicRenderQueue(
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

            const auto = createDynamicAutoEnqueue({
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

            const inspect = () => auto.inspect({
                url: PAGE,
                html: HTML,
                eventCount: 0
            });

            await t.test(
                'unregistered source cannot enqueue',
                async () => {

                    const result = await inspect();

                    assert.equal(
                        result.status,
                        'SOURCE_NOT_REGISTERED'
                    );

                    assert.equal(
                        result.jobId,
                        null
                    );

                    assert.equal(
                        await queue.claim(),
                        null
                    );
                }
            );

            await t.test(
                'disabled source cannot enqueue',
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
                            VALUES ($1,$2,false,false)
                            RETURNING id::text AS id
                        `, [
                            'API integration test',
                            HOST
                        ]);

                    sourceId = source.id;

                    const result = await inspect();

                    assert.equal(
                        result.status,
                        'SOURCE_DISABLED'
                    );

                    assert.equal(
                        await queue.claim(),
                        null
                    );
                }
            );

            await t.test(
                'enabled source enqueues real Redis job',
                async () => {

                    await db.query(`
                        UPDATE public.event_image_sources
                        SET discovery_abilitata = true
                        WHERE id = $1
                    `, [sourceId]);

                    const result = await inspect();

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

                    jobId = result.jobId;

                    const job =
                        await queue.get(jobId);

                    assert.equal(
                        job.state,
                        'PENDING'
                    );
                }
            );

            await t.test(
                'worker captures API using Chromium',
                async () => {

                    const processed =
                        await processRenderJob(
                            queue,
                            async requestedUrl => {

                                assert.equal(
                                    requestedUrl,
                                    PAGE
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

                    const job =
                        await queue.get(jobId);

                    assert.equal(
                        job.state,
                        'COMPLETED'
                    );

                    assert.equal(
                        job.apiCandidates.length,
                        1
                    );

                    assert.match(
                        job.html,
                        /Concerto di prova/
                    );
                }
            );

            await t.test(
                'recovers authorized API candidate',
                async () => {

                    const result = await inspect();

                    assert.equal(
                        result.status,
                        'COMPLETED'
                    );

                    assert.equal(
                        result.jobId,
                        jobId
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
                            .searchParams.get('app_code'),
                        '78887'
                    );

                    assert.match(
                        result.html,
                        /Festival di prova/
                    );
                }
            );

            await t.test(
                'revoked source cannot recover cached job',
                async () => {

                    await db.query(`
                        UPDATE public.event_image_sources
                        SET discovery_abilitata = false
                        WHERE id = $1
                    `, [sourceId]);

                    const result = await inspect();

                    assert.equal(
                        result.status,
                        'SOURCE_DISABLED'
                    );

                    assert.equal(
                        result.apiCandidates.length,
                        0
                    );

                    assert.equal(
                        result.html,
                        null
                    );
                }
            );

            await t.test(
                'reactivated source recovers cached candidate',
                async () => {

                    await db.query(`
                        UPDATE public.event_image_sources
                        SET discovery_abilitata = true
                        WHERE id = $1
                    `, [sourceId]);

                    const result = await inspect();

                    assert.equal(
                        result.status,
                        'COMPLETED'
                    );

                    assert.equal(
                        result.jobId,
                        jobId
                    );

                    assert.equal(
                        result.apiCandidates.length,
                        1
                    );

                    assert.equal(
                        result.apiCandidates[0]
                            .requiresApproval,
                        true
                    );

                    assert.equal(
                        await queue.claim(),
                        null
                    );
                }
            );
            await t.test(
                'revocation between authorization checks rejects HTML and API candidates',
                async () => {

                    let requestCalls = 0;
                    let revocationApplied = false;

                    const revocationBackend = {
                        ...backend,

                        async request(value) {

                            requestCalls++;

                            const job = await bridge.request(value);

                            assert.equal(
                                job.status,
                                'COMPLETED'
                            );

                            assert.equal(
                                job.apiCandidates.length,
                                1
                            );

                            const updated = await db.query(`
                                UPDATE public.event_image_sources
                                SET discovery_abilitata = false
                                WHERE id = $1
                            `, [sourceId]);

                            assert.equal(updated.rowCount, 1);

                            revocationApplied = true;

                            return job;

                        }
                    };

                    const revocationAuto =
                        createDynamicAutoEnqueue({
                            db,
                            redis,
                            backend: revocationBackend,
                            env: {
                                EVENT_DYNAMIC_RENDER_ENABLED:
                                    'true',
                                EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS:
                                    HOST
                            }
                        });

                    try {

                        const result =
                            await revocationAuto.inspect({
                                url: PAGE,
                                html: HTML,
                                eventCount: 0
                            });

                        assert.equal(requestCalls, 1);

                        assert.equal(revocationApplied, true);

                        assert.equal(result.status, 'SOURCE_DISABLED');
                        assert.equal(result.html, null);
                        assert.deepEqual(result.apiCandidates, []);
                        assert.equal(result.sourceId, null);
                        assert.equal(result.jobId, null);
                        assert.equal(result.apiRecovery, undefined);

                        const { rows: [source] } =
                            await db.query(`
                                SELECT discovery_abilitata
                                FROM public.event_image_sources
                                WHERE id = $1
                            `, [sourceId]);

                        assert.equal(
                            source.discovery_abilitata,
                            false
                        );

                        const cached =
                            await queue.get(jobId);

                        assert.equal(
                            cached.state,
                            'COMPLETED'
                        );

                        assert.equal(
                            cached.apiCandidates.length,
                            1
                        );

                    } finally {

                        await db.query(`
                            UPDATE public.event_image_sources
                            SET discovery_abilitata = true
                            WHERE id = $1
                        `, [sourceId]);

                    }

                }
            );

            await t.test('HTML-only cached job is blocked after revocation', async () => {
                const htmlPage = PAGE + '#html-only';
                const pending = await auto.inspect({ url: htmlPage, html: HTML, eventCount: 0 });
                assert.equal(pending.status, 'PENDING');
                const htmlOnly = '<html><body>HTML-only test event</body></html>';
                const processed = await processRenderJob(queue, async requestedUrl => {
                    assert.equal(requestedUrl, htmlPage);
                    return htmlOnly;
                }, { heartbeatMs: 200 });
                assert.equal(processed, true);
                const cached = await queue.get(pending.jobId);
                assert.equal(cached.state, 'COMPLETED');
                assert.ok(
    cached.apiCandidates === undefined ||
    (
        Array.isArray(cached.apiCandidates) &&
        cached.apiCandidates.length === 0
    ),
    'HTML-only Redis job must not contain API candidates'
);

assert.equal(cached.html, htmlOnly);
                const authorized = await auto.inspect({ url: htmlPage, html: HTML, eventCount: 0 });
                assert.equal(authorized.status, 'COMPLETED');
                assert.equal(authorized.html, htmlOnly);
assert.deepEqual(authorized.apiCandidates, []);
assert.equal(authorized.sourceId, sourceId);
assert.equal(authorized.jobId, pending.jobId);
                let requestCalls = 0;
                const revocationAuto = createDynamicAutoEnqueue({
                    db, redis,
                    backend: {
                        ...backend,
                        async request(value) {
                            requestCalls++;
                            const job = await bridge.request(value);
                            assert.equal(job.status, 'COMPLETED');
                            assert.deepEqual(job.apiCandidates, []);
                            const updated = await db.query(`
                                UPDATE public.event_image_sources
                                SET discovery_abilitata = false WHERE id = $1
                            `, [sourceId]);
                            assert.equal(updated.rowCount, 1);
                            return job;
                        }
                    },
                    env: {
                        EVENT_DYNAMIC_RENDER_ENABLED: 'true',
                        EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS: HOST
                    }
                });
                try {
                    const result = await revocationAuto.inspect({ url: htmlPage, html: HTML, eventCount: 0 });
                    assert.equal(requestCalls, 1);
                    assert.equal(result.status, 'SOURCE_DISABLED');
                    assert.equal(result.html, null);
                    assert.deepEqual(result.apiCandidates, []);
                    assert.equal(result.sourceId, null);
                    assert.equal(result.jobId, null);
                    assert.equal(result.apiRecovery, undefined);
                    assert.equal((await queue.get(pending.jobId)).html, htmlOnly);
                } finally {
                    await db.query(`UPDATE public.event_image_sources SET discovery_abilitata = true WHERE id = $1`, [sourceId]);
                }
                const restored = await auto.inspect({ url: htmlPage, html: HTML, eventCount: 0 });
                assert.equal(restored.status, 'COMPLETED');
                assert.equal(restored.html, htmlOnly);
                assert.equal(restored.jobId, pending.jobId);
                assert.deepEqual(restored.apiCandidates, []);
            });

            await t.test(
                'recovery does not persist API profiles',
                async () => {

                    const { rows: [result] } =
                        await db.query(`
                            SELECT COUNT(*)::integer AS total
                            FROM public.event_api_profiles
                            WHERE source_id = $1
                        `, [sourceId]);

                    assert.equal(result.total, 0);
                }
            );

            await db.query('ROLLBACK');

            transactionStarted = false;

            await t.test(
                'rollback removes test source',
                async () => {

                    const { rows: [result] } =
                        await db.query(`
                            SELECT COUNT(*)::integer AS total
                            FROM public.event_image_sources
                            WHERE dominio = $1
                        `, [HOST]);

                    assert.equal(result.total, 0);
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
