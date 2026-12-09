import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

let sequence = 0;

async function freshModule() {

    const url = new URL(
        '../services/eventi/event-authorization-db.service.js',
        import.meta.url
    );

    url.searchParams.set(
        'shutdownTest',
        String(++sequence)
    );

    return import(url.href);

}

async function withLocalPool(run) {

    const password =
        process.env.EVENT_API_TEST_PASSWORD;

    assert.ok(
        password,
        'EVENT_API_TEST_PASSWORD missing'
    );

    const keys = [
        'DATABASE_URL',
        'DATABASE_SSL_MODE',
        'NODE_ENV'
    ];

    const previous = Object.fromEntries(
        keys.map(key => [key, process.env[key]])
    );

    const url = new URL(
        'postgresql://turentu_api_tester@127.0.0.1:5432/turentu_api_test'
    );

    url.password = password;

    process.env.DATABASE_URL = url.toString();
    process.env.DATABASE_SSL_MODE = 'disable';
    process.env.NODE_ENV = 'test';

    let service;

    try {

        service = await freshModule();

        const pool =
            service.getEventAuthorizationPool();

        const identity = await pool.query(`
            SELECT
                current_database() AS db,
                current_user AS usr
        `);

        assert.equal(
            identity.rows[0].db,
            'turentu_api_test'
        );

        assert.equal(
            identity.rows[0].usr,
            'turentu_api_tester'
        );

        await run(service, pool);

    } finally {

        try {

            if (service) {

                await service.closeEventAuthorizationPool();

            }

        } finally {

            for (const key of keys) {

                if (previous[key] === undefined) {

                    delete process.env[key];

                } else {

                    process.env[key] = previous[key];

                }

            }

        }

    }

}

test('singleton reuses the same PostgreSQL pool', async () => {

    await withLocalPool(async (service, pool) => {

        assert.strictEqual(
            service.getEventAuthorizationPool(),
            pool
        );

        assert.equal(pool.totalCount, 1);

    });

});

test('shutdown closes idle PostgreSQL connections', async () => {

    await withLocalPool(async (service, pool) => {

        assert.ok(pool.idleCount > 0);

        await service.closeEventAuthorizationPool();

        assert.equal(pool.totalCount, 0);
        assert.equal(pool.idleCount, 0);
        assert.equal(pool.waitingCount, 0);

    });

});

test('concurrent shutdown closes PostgreSQL pool once', async () => {

    await withLocalPool(async (service, pool) => {

        const originalEnd = pool.end.bind(pool);

        let calls = 0;

        pool.end = (...args) => {

            calls++;

            return originalEnd(...args);

        };

        const promises = Array.from(
            { length: 20 },
            () => service.closeEventAuthorizationPool()
        );

        for (const promise of promises) {

            assert.strictEqual(
                promise,
                promises[0]
            );

        }

        await Promise.all(promises);

        assert.equal(calls, 1);
        assert.equal(pool.totalCount, 0);

    });

});

test('shutdown waits for checked-out PostgreSQL client', async () => {

    await withLocalPool(async (service, pool) => {

        const client = await pool.connect();

        let closed = false;

        const closing =
            service.closeEventAuthorizationPool()
                .then(() => {
                    closed = true;
                });

        try {

            await delay(50);

            assert.equal(closed, false);

            const result = await client.query(
                'SELECT 42 AS value'
            );

            assert.equal(
                result.rows[0].value,
                42
            );

        } finally {

            client.release();

        }

        await closing;

        assert.equal(closed, true);
        assert.equal(pool.totalCount, 0);

    });

});

test('shutdown rejects singleton access while draining', async () => {

    await withLocalPool(async (service, pool) => {

        const client = await pool.connect();

        const closing =
            service.closeEventAuthorizationPool();

        try {

            assert.throws(
                () => service.getEventAuthorizationPool(),
                { code: 'DATABASE_UNAVAILABLE' }
            );

        } finally {

            client.release();

        }

        await closing;

        assert.throws(
            () => service.getEventAuthorizationPool(),
            { code: 'DATABASE_UNAVAILABLE' }
        );

    });

});

test('shutdown completes an active authorization query', async () => {

    await withLocalPool(async (service, pool) => {

        const query = service.queryEventAuthorization(
            pool,
            'SELECT pg_sleep(0.3), 42 AS value',
            [],
            { timeoutMs: 2000 }
        );

        try {

            const deadline = Date.now() + 1000;

            while (
                pool.totalCount === pool.idleCount ||
                pool.waitingCount > 0
            ) {

                assert.ok(
                    Date.now() < deadline,
                    'Client acquisition deadline exceeded'
                );

                await delay(10);

            }

            const closing =
                service.closeEventAuthorizationPool();

            const result = await query;

            assert.equal(
                result.rows[0].value,
                42
            );

            await closing;

            assert.equal(pool.totalCount, 0);

        } finally {

            await query.catch(() => {});

        }

    });

});

test('independent pool remains usable after singleton shutdown', async () => {

    await withLocalPool(async (service) => {

        const independent =
            service.createEventAuthorizationPool();

        try {

            await service.closeEventAuthorizationPool();

            const result = await independent.query(
                'SELECT 42 AS value'
            );

            assert.equal(
                result.rows[0].value,
                42
            );

        } finally {

            await independent.end();

        }

    });

});