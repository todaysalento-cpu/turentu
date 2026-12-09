
import pg from 'pg';
import { performance } from 'node:perf_hooks';
import { databaseOptions } from '../../config/database.js';

const { Pool } = pg;

const MAX_CONCURRENT = 2;

let authorizationPool = null;

let authorizationPoolClosing = false;

let authorizationPoolClosePromise = null;

const activeOperations = new WeakMap();

function timeoutError() {

    const error = new Error('DATABASE_TIMEOUT');

    error.code = 'DATABASE_TIMEOUT';

    return error;

}

function normalizeError(error) {

    if (
        error?.code === '57014' ||
        error?.code === 'DATABASE_TIMEOUT' ||
        /timeout|timed out/i.test(
            String(error?.message ?? '')
        )
    ) {
        return timeoutError();
    }

    return error;

}

export function createEventAuthorizationPool({
    env = process.env,
    PoolClass = Pool
} = {}) {

    const options = databaseOptions(env);

    const url = new URL(options.connectionString);

    const protectedParameters = new Set([
        'statement_timeout',
        'query_timeout',
        'connectiontimeoutmillis',
        'connect_timeout',
        'idletimeoutmillis',
        'max',
        'options'
    ]);

    for (const name of [...url.searchParams.keys()]) {

        if (
            protectedParameters.has(
                name.toLowerCase()
            )
        ) {
            url.searchParams.delete(name);
        }

    }

    const pool = new PoolClass({
        ...options,
        connectionString: url.toString(),
        max: MAX_CONCURRENT,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 2000,
        statement_timeout: 1500,
        query_timeout: 2000,
        application_name: 'turentu-event-authorization'
    });

    pool.on('error', () => {

        console.error(
            '[event-authorization-db] Idle connection error'
        );

    });

    return pool;

}
export function getEventAuthorizationPool() {

    if (authorizationPoolClosing) {

        const error = new Error(
            'DATABASE_UNAVAILABLE'
        );

        error.code = 'DATABASE_UNAVAILABLE';

        throw error;

    }

    if (!authorizationPool) {

        authorizationPool =
            createEventAuthorizationPool();

    }

    return authorizationPool;

}
export function closeEventAuthorizationPool() {

    if (authorizationPoolClosePromise) {

        return authorizationPoolClosePromise;

    }

    authorizationPoolClosing = true;

    const pool = authorizationPool;

    authorizationPoolClosePromise =
        Promise.resolve().then(async () => {

            try {

                if (pool) {

                    await pool.end();

                }

            } finally {

                authorizationPool = null;

            }

        });

    return authorizationPoolClosePromise;

}

export async function queryEventAuthorization(
    db,
    text,
    values,
    { timeoutMs = 2000 } = {}
) {

    if (
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 100 ||
        timeoutMs > 10000
    ) {
        throw new Error('INVALID_AUTHORIZATION_TIMEOUT');
    }

    if (!db || typeof db.query !== 'function') {
        throw new Error('DATABASE_UNAVAILABLE');
    }

    const active = activeOperations.get(db) ?? 0;

    // Reject immediately instead of building
    // an unlimited PostgreSQL waiting queue.

    if (active >= MAX_CONCURRENT) {
        throw timeoutError();
    }

    activeOperations.set(db, active + 1);

    const expiresAt = performance.now() + timeoutMs;

    let timer;
    let client = null;
    let expired = false;
    let released = false;
    let slotReleased = false;

    function isExpired() {

        return expired ||
            performance.now() >= expiresAt;

    }

    function releaseSlot() {

        if (slotReleased) {
            return;
        }

        slotReleased = true;

        const remaining =
            (activeOperations.get(db) ?? 1) - 1;

        if (remaining <= 0) {

            activeOperations.delete(db);

        } else {

            activeOperations.set(db, remaining);

        }

    }

    function releaseClient(destroy = false) {

        if (!client || released) {
            return;
        }

        released = true;

        client.release(destroy);

    }

    const deadline = new Promise((_, reject) => {

        timer = setTimeout(() => {

            expired = true;

            reject(timeoutError());

            if (client && !released) {

                try {
                    releaseClient(true);
                } catch {
                    // Preserve fail-closed behavior.
                }

            }

        }, timeoutMs);

    });

    const operation = Promise.resolve().then(async () => {

        try {

            if (isExpired()) {
                throw timeoutError();
            }

            // Explicit connection lifecycle for pg.Pool.

            if (
    typeof db.connect === 'function' &&
    typeof db.release !== 'function' &&
    !(db instanceof pg.Client)
) {

                client = await db.connect();

                if (isExpired()) {

                    releaseClient();

                    throw timeoutError();

                }

                const response = await client.query(
                    text,
                    values
                );

                if (isExpired()) {

                    releaseClient(true);

                    throw timeoutError();

                }

                return response;

            }

            // Compatibility with query-only adapters
            // and existing unit-test mocks.

            const response = await db.query(
                text,
                values
            );

            if (isExpired()) {
                throw timeoutError();
            }

            return response;

        } catch (error) {

            const normalized = normalizeError(error);

            if (
                client &&
                normalized?.code === 'DATABASE_TIMEOUT'
            ) {
                releaseClient(true);
            }

            throw normalized;

        } finally {

            try {

                releaseClient();

            } finally {

                releaseSlot();

            }

        }

    });

    try {

        const response = await Promise.race([
            operation,
            deadline
        ]);

        if (isExpired()) {
            throw timeoutError();
        }

        return response;

    } catch (error) {

        throw normalizeError(error);

    } finally {

        clearTimeout(timer);

    }

}
