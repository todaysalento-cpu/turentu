import test from 'node:test';
import assert from 'node:assert/strict';

async function freshModule() {

    const url = new URL(
        '../services/eventi/event-authorization-db.service.js',
        import.meta.url
    );

    url.searchParams.set(
        'test',
        String(++moduleSequence)
    );

    return import(url.href);

}

let moduleSequence = 0;

test('shutdown succeeds without initialized pool', async () => {

    const service = await freshModule();

    await service.closeEventAuthorizationPool();

});

test('shutdown is idempotent', async () => {

    const service = await freshModule();

    const first = service.closeEventAuthorizationPool();

    const second = service.closeEventAuthorizationPool();

    assert.strictEqual(first, second);

    await first;

    assert.strictEqual(
        service.closeEventAuthorizationPool(),
        first
    );

});

test('concurrent shutdown calls share one promise', async () => {

    const service = await freshModule();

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

});

test('pool cannot initialize during shutdown', async () => {

    const service = await freshModule();

    const closing =
        service.closeEventAuthorizationPool();

    assert.throws(
        () => service.getEventAuthorizationPool(),
        { code: 'DATABASE_UNAVAILABLE' }
    );

    await closing;

});

test('pool cannot reopen after shutdown', async () => {

    const service = await freshModule();

    await service.closeEventAuthorizationPool();

    assert.throws(
        () => service.getEventAuthorizationPool(),
        { code: 'DATABASE_UNAVAILABLE' }
    );

});

test('shutdown state is isolated between module instances', async () => {

    const first = await freshModule();

    const second = await freshModule();

    const firstClosing =
        first.closeEventAuthorizationPool();

    const secondClosing =
        second.closeEventAuthorizationPool();

    assert.notStrictEqual(
        firstClosing,
        secondClosing
    );

    await Promise.all([
        firstClosing,
        secondClosing
    ]);

});