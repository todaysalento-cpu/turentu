import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';

import {
    createDynamicRenderQueue
} from '../services/eventi/event-dynamic-render-queue.service.js';

import {
    renderRoutedPage
} from '../services/eventi/event-dynamic-render.service.js';

import {
    processRenderJob
} from '../workers/event-dynamic-render.worker.js';

const REDIS_URL = 'redis://127.0.0.1:6385';

const HOST = 'example.com';

const PAGE = `https://${HOST}/eventi/`;

const API =
    `https://${HOST}/api/eventi?app_code=78887`;

const FIXTURE = {
    data: [
        {
            id: 101,
            nome: 'Concerto di prova',
            inizio: '20-12-2030 21:00',
            fine: '20-12-2030 23:00'
        },
        {
            id: 102,
            nome: 'Festival di prova',
            inizio: '21-12-2030 18:00',
            fine: '21-12-2030 23:00'
        },
        {
            id: 103,
            nome: 'Teatro di prova',
            inizio: '22-12-2030 20:00',
            fine: '22-12-2030 22:00'
        }
    ],
    meta: {
        current_page: 1,
        last_page: 1,
        total: 3
    }
};

const HTML = `
<!DOCTYPE html>
<html>
<head>
    <title>Eventi territoriali</title>
</head>
<body>
    <main id="events"></main>
    <script>
        fetch('/api/eventi?app_code=78887')
            .then(response => response.json())
            .then(payload => {
                document.getElementById('events')
                    .textContent = payload.data
                    .map(event => event.nome)
                    .join(' | ');
            });
    </script>
</body>
</html>
`;

test(
    'Redis + Chromium + API capture round trip',
    { timeout: 60000 },
    async () => {

        assert.equal(
            process.env.EVENT_RENDER_TEST_REDIS_URL,
            REDIS_URL,
            'Local test Redis required'
        );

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

        const prefix =
            `turentu:event-render:test:${randomUUID()}`;

        const requests = [];

        const network = {

            async read(url, options) {

                assert.equal(
                    options.method,
                    'GET'
                );

                requests.push(url);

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

        await redis.connect();

        try {

            const queue = createDynamicRenderQueue(
                redis,
                {
                    prefix,
                    enabled: true
                }
            );

            const job = await queue.enqueue(PAGE);

            assert.equal(
                job.state,
                'PENDING'
            );

            const processed = await processRenderJob(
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
                            apiCaptureHosts: [HOST],
                            timeout: 15000
                        }
                    );

                },
                {
                    heartbeatMs: 200
                }
            );

            assert.equal(processed, true);

            const result = await queue.get(job.id);

            assert.equal(
                result.state,
                'COMPLETED'
            );

            assert.equal(result.attempts, 1);

            assert.ok(requests.includes(PAGE));

            assert.ok(requests.includes(API));

            assert.match(
                result.html,
                /Concerto di prova/
            );

            assert.match(
                result.html,
                /Festival di prova/
            );

            assert.match(
                result.html,
                /Teatro di prova/
            );

            assert.ok(
                Array.isArray(result.apiCandidates)
            );

            assert.equal(
                result.apiCandidates.length,
                1
            );

            const candidate =
                result.apiCandidates[0];

            assert.equal(
                candidate.sampleCount,
                3
            );

            assert.equal(
                candidate.requiresApproval,
                true
            );

            assert.ok(
                candidate.score >= 0.6
            );

            const candidateUrl =
                new URL(candidate.url);

            assert.equal(
                candidateUrl.hostname,
                HOST
            );

            assert.equal(
                candidateUrl.searchParams.get(
                    'app_code'
                ),
                '78887'
            );

            assert.ok(
                candidate.fieldMapping
            );

            assert.deepEqual(
                candidate.fieldMapping.fields.title,
                ['nome']
            );

            assert.deepEqual(
                candidate.fieldMapping.fields.start,
                ['inizio']
            );

            assert.deepEqual(
                candidate.fieldMapping.fields.externalId,
                ['id']
            );

            assert.equal(
                Object.hasOwn(candidate, 'body'),
                false
            );

            assert.equal(
                Object.hasOwn(candidate, 'data'),
                false
            );

            assert.equal(
                await queue.claim(),
                null
            );

        } finally {

            try {

                await redis.del(`${prefix}:jobs`);

            } finally {

                await redis.quit();

            }

        }

    }
);