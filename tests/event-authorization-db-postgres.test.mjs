
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
    createEventAuthorizationPool,
    queryEventAuthorization
} from '../services/eventi/event-authorization-db.service.js';

const password = process.env.EVENT_API_TEST_PASSWORD;

assert.ok(
    password,
    'EVENT_API_TEST_PASSWORD is required'
);

const url = new URL(
    'postgresql://turentu_api_tester@127.0.0.1:5432/turentu_api_test'
);

url.password = password;

const env = {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: url.toString(),
    DATABASE_SSL_MODE: 'disable'
};

const delay = ms =>
    new Promise(resolve => setTimeout(resolve, ms));

const isTimeout = error =>
    error?.code === 'DATABASE_TIMEOUT';

async function withPool(callback) {

    const pool = createEventAuthorizationPool({
        env
    });

    try {

        const identity = await pool.query(`
            SELECT
                current_database() AS database,
                current_user AS username,
                inet_server_addr()::text AS address
        `);

        assert.equal(
            identity.rows[0].database,
            'turentu_api_test'
        );

        assert.equal(
            identity.rows[0].username,
            'turentu_api_tester'
        );

        assert.equal(
            identity.rows[0].address,
            '127.0.0.1/32'
        );

        await callback(pool);

    } finally {

        await pool.end();

    }

}

async function waitUntil(
    predicate,
    timeoutMs = 5000
) {

    const start = performance.now();

    while (!predicate()) {

        if (
            performance.now() - start >
            timeoutMs
        ) {
            throw new Error(
                'POOL_RECOVERY_TIMEOUT'
            );
        }

        await delay(25);

    }

}

test('real pool uses dedicated configuration', async () => {

    await withPool(async pool => {

        assert.equal(pool.options.max, 2);

        assert.equal(
            pool.options.connectionTimeoutMillis,
            2000
        );

        assert.equal(
            pool.options.idleTimeoutMillis,
            10000
        );

        const result = await pool.query(`
            SELECT
                current_setting(
                    'statement_timeout'
                ) AS statement_timeout,
                current_setting(
                    'application_name'
                ) AS application_name
        `);

        assert.equal(
            result.rows[0].statement_timeout,
            '1500ms'
        );

        assert.equal(
            result.rows[0].application_name,
            'turentu-event-authorization'
        );

    });

});

test('real authorization query succeeds', async () => {

    await withPool(async pool => {

        const result =
            await queryEventAuthorization(
                pool,
                'SELECT $1::integer AS value',
                [42]
            );

        assert.equal(
            result.rows[0].value,
            42
        );

        assert.equal(pool.waitingCount, 0);

    });

});

test('real PostgreSQL statement timeout', async () => {

    await withPool(async pool => {

        const start = performance.now();

        await assert.rejects(

            queryEventAuthorization(
                pool,
                'SELECT pg_sleep(4)',
                [],
                { timeoutMs: 3000 }
            ),

            isTimeout

        );

        const elapsed =
            performance.now() - start;

        assert.ok(elapsed >= 1000);

        assert.ok(elapsed < 3000);

        const result =
            await queryEventAuthorization(
                pool,
                'SELECT 1 AS value',
                []
            );

        assert.equal(
            result.rows[0].value,
            1
        );

    });

});

test('real application deadline destroys active connection', async () => {

    await withPool(async pool => {

        const initial = await pool.query(
            'SELECT pg_backend_pid() AS pid'
        );

        const initialPid =
            initial.rows[0].pid;

        await assert.rejects(

            queryEventAuthorization(
                pool,
                'SELECT pg_sleep(4)',
                [],
                { timeoutMs: 300 }
            ),

            isTimeout

        );

        await waitUntil(
            () => pool.totalCount === 0
        );

        const result =
            await queryEventAuthorization(
                pool,
                'SELECT pg_backend_pid() AS pid',
                []
            );

        assert.notEqual(
            result.rows[0].pid,
            initialPid
        );

        assert.equal(pool.waitingCount, 0);

    });

});

test('real pool rejects third concurrent operation', async () => {

    await withPool(async pool => {

        const first =
            queryEventAuthorization(
                pool,
                'SELECT pg_sleep(0.7)',
                []
            );

        const second =
            queryEventAuthorization(
                pool,
                'SELECT pg_sleep(0.7)',
                []
            );

        try {

            // Wait until both connections
            // have actually been acquired.

            await waitUntil(
                () =>
                    pool.totalCount === 2 &&
                    pool.idleCount === 0 &&
                    pool.waitingCount === 0,
                500
            );

            const waitingBefore =
                pool.waitingCount;

            const totalBefore =
                pool.totalCount;

            const start = performance.now();

            await assert.rejects(

                queryEventAuthorization(
                    pool,
                    'SELECT 1',
                    []
                ),

                isTimeout

            );

            const elapsed =
                performance.now() - start;

            assert.ok(elapsed < 200);

            // The rejected request must not
            // add connections or waiting clients.

            assert.equal(
                pool.waitingCount,
                waitingBefore
            );

            assert.equal(
                pool.totalCount,
                totalBefore
            );

            assert.ok(pool.totalCount <= 2);

        } finally {

            await Promise.all([first, second]);

        }

        assert.equal(pool.waitingCount, 0);

        assert.equal(
            pool.idleCount,
            pool.totalCount
        );

        const result =
            await queryEventAuthorization(
                pool,
                'SELECT 1 AS value',
                []
            );

        assert.equal(
            result.rows[0].value,
            1
        );

    });

});


test('real pool releases late connection without SQL', async () => {

    await withPool(async pool => {

        const first = await pool.connect();

        let second;

        try {

            second = await pool.connect();

            await assert.rejects(

                queryEventAuthorization(
                    pool,
                    'SELECT 1 / 0',
                    [],
                    { timeoutMs: 100 }
                ),

                isTimeout

            );

        } finally {

            first.release();

            if (second) {
                second.release();
            }

        }

        await waitUntil(
            () =>
                pool.waitingCount === 0 &&
                pool.idleCount === pool.totalCount
        );

        const result =
            await queryEventAuthorization(
                pool,
                'SELECT 1 AS value',
                []
            );

        assert.equal(
            result.rows[0].value,
            1
        );

    });

});

test('real pool recovers after repeated timeouts', async () => {

    await withPool(async pool => {

        for (let i = 0; i < 3; i++) {

            await assert.rejects(

                queryEventAuthorization(
                    pool,
                    'SELECT pg_sleep(2)',
                    [],
                    { timeoutMs: 300 }
                ),

                isTimeout

            );

            await waitUntil(
                () => pool.totalCount === 0
            );

        }

        const result =
            await queryEventAuthorization(
                pool,
                'SELECT 123 AS value',
                []
            );

        assert.equal(
            result.rows[0].value,
            123
        );

        assert.equal(pool.waitingCount, 0);

        assert.ok(pool.totalCount <= 2);

    });

});

test('real pool closes all connections', async () => {

    const pool = createEventAuthorizationPool({
        env
    });

    try {

        await queryEventAuthorization(
            pool,
            'SELECT 1',
            []
        );

    } finally {

        await pool.end();

    }

    assert.equal(pool.totalCount, 0);

    assert.equal(pool.idleCount, 0);

    assert.equal(pool.waitingCount, 0);

});
