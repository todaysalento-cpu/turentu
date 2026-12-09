
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    queryEventAuthorization
} from '../services/eventi/event-authorization-db.service.js';

const SQL = 'SELECT 1';

const delay = ms =>
    new Promise(resolve => setTimeout(resolve, ms));

function deferred() {

    let resolve;
    let reject;

    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };

}

const isTimeout = error =>
    error?.code === 'DATABASE_TIMEOUT';

test('successful query returns result', async () => {

    const db = {
        async query() {
            return { rows: [{ id: 1 }] };
        }
    };

    const result = await queryEventAuthorization(
        db, SQL, []
    );

    assert.equal(result.rows[0].id, 1);

});

test('invalid timeout is rejected', async () => {

    const db = {
        async query() {
            return { rows: [] };
        }
    };

    await assert.rejects(
        queryEventAuthorization(
            db, SQL, [], { timeoutMs: 10 }
        ),
        /INVALID_AUTHORIZATION_TIMEOUT/
    );

});

test('missing database is rejected', async () => {

    await assert.rejects(
        queryEventAuthorization(null, SQL, []),
        /DATABASE_UNAVAILABLE/
    );

});

test('query-only adapter respects deadline', async () => {

    const pending = deferred();

    const db = {
        query() {
            return pending.promise;
        }
    };

    try {

        await assert.rejects(
            queryEventAuthorization(
                db, SQL, [], { timeoutMs: 100 }
            ),
            isTimeout
        );

    } finally {

        pending.resolve({ rows: [] });

    }

});

test('PostgreSQL statement timeout is normalized', async () => {

    const db = {
        async query() {

            const error = new Error('cancelled');

            error.code = '57014';

            throw error;

        }
    };

    await assert.rejects(
        queryEventAuthorization(db, SQL, []),
        isTimeout
    );

});

test('ordinary database errors remain unchanged', async () => {

    const failure = new Error('connection refused');

    const db = {
        async query() {
            throw failure;
        }
    };

    await assert.rejects(
        queryEventAuthorization(db, SQL, []),
        error => error === failure
    );

});

test('third concurrent operation is rejected', async () => {

    const pending = deferred();

    let calls = 0;

    const db = {
        query() {

            calls++;

            return pending.promise;

        }
    };

    const first = queryEventAuthorization(
        db, SQL, []
    );

    const second = queryEventAuthorization(
        db, SQL, []
    );

    try {

        await assert.rejects(
            queryEventAuthorization(db, SQL, []),
            isTimeout
        );

        assert.equal(calls, 2);

    } finally {

        pending.resolve({ rows: [] });

        await Promise.all([first, second]);

    }

});

test('capacity is restored after completion', async () => {

    const db = {
        async query() {
            return { rows: [] };
        }
    };

    for (let i = 0; i < 10; i++) {

        await queryEventAuthorization(
            db, SQL, []
        );

    }

});

test('capacity is restored after database error', async () => {

    let calls = 0;

    const db = {
        async query() {

            calls++;

            if (calls <= 2) {
                throw new Error('database error');
            }

            return { rows: [] };

        }
    };

    await assert.rejects(
        queryEventAuthorization(db, SQL, [])
    );

    await assert.rejects(
        queryEventAuthorization(db, SQL, [])
    );

    await queryEventAuthorization(db, SQL, []);

    assert.equal(calls, 3);

});

test('timed out adapters retain occupied slots', async () => {

    const pending = deferred();

    let calls = 0;

    const db = {
        query() {

            calls++;

            return pending.promise;

        }
    };

    try {

        await Promise.all([

            assert.rejects(
                queryEventAuthorization(
                    db, SQL, [], { timeoutMs: 100 }
                ),
                isTimeout
            ),

            assert.rejects(
                queryEventAuthorization(
                    db, SQL, [], { timeoutMs: 100 }
                ),
                isTimeout
            )

        ]);

        await assert.rejects(
            queryEventAuthorization(db, SQL, []),
            isTimeout
        );

        assert.equal(calls, 2);

    } finally {

        pending.resolve({ rows: [] });

    }

    await delay(0);

    await queryEventAuthorization(db, SQL, []);

    assert.equal(calls, 3);

});

test('late connection is released without executing SQL', async () => {

    const pending = deferred();

    const releases = [];

    let queries = 0;

    const client = {

        async query() {

            queries++;

            return { rows: [] };

        },

        release(destroy) {

            releases.push(destroy);

        }

    };

    const db = {

        async query() {
            assert.fail('Unexpected pool.query');
        },

        connect() {
            return pending.promise;
        }

    };

    try {

        await assert.rejects(
            queryEventAuthorization(
                db, SQL, [], { timeoutMs: 100 }
            ),
            isTimeout
        );

    } finally {

        pending.resolve(client);

    }

    await delay(0);

    assert.equal(queries, 0);

    assert.deepEqual(releases, [false]);

});

test('active query timeout destroys connection once', async () => {

    const pending = deferred();

    const releases = [];

    const client = {

        query() {
            return pending.promise;
        },

        release(destroy) {
            releases.push(destroy);
        }

    };

    const db = {

        async query() {
            assert.fail('Unexpected pool.query');
        },

        async connect() {
            return client;
        }

    };

    try {

        await assert.rejects(
            queryEventAuthorization(
                db, SQL, [], { timeoutMs: 100 }
            ),
            isTimeout
        );

        assert.deepEqual(releases, [true]);

    } finally {

        pending.resolve({ rows: [] });

    }

    await delay(0);

    assert.deepEqual(releases, [true]);

});

test('successful connection is released once', async () => {

    const releases = [];

    const db = {

        async query() {
            assert.fail('Unexpected pool.query');
        },

        async connect() {

            return {

                async query() {
                    return { rows: [{ id: 1 }] };
                },

                release(destroy) {
                    releases.push(destroy);
                }

            };

        }

    };

    const result = await queryEventAuthorization(
        db, SQL, []
    );

    assert.equal(result.rows[0].id, 1);

    assert.deepEqual(releases, [false]);

});

test('late query rejection is handled safely', async () => {

    const pending = deferred();

    const db = {
        query() {
            return pending.promise;
        }
    };

    await assert.rejects(
        queryEventAuthorization(
            db, SQL, [], { timeoutMs: 100 }
        ),
        isTimeout
    );

    pending.reject(
        new Error('late database failure')
    );

    await delay(0);

});

test('independent adapters have independent capacity', async () => {

    const pending = deferred();

    const firstDb = {
        query: () => pending.promise
    };

    const secondDb = {
        async query() {
            return { rows: [] };
        }
    };

    const first = queryEventAuthorization(
        firstDb, SQL, []
    );

    const second = queryEventAuthorization(
        firstDb, SQL, []
    );

    try {

        await queryEventAuthorization(
            secondDb, SQL, []
        );

    } finally {

        pending.resolve({ rows: [] });

        await Promise.all([first, second]);

    }

});
test('checked-out client is not reconnected', async () => {

    let connectCalls = 0;

    const db = {
        async connect() {
            connectCalls++;
            throw new Error('ALREADY_CONNECTED');
        },
        async query() {
            return { rows: [{ id: 1 }] };
        },
        release() {}
    };

    const result = await queryEventAuthorization(
        db, 'SELECT 1', []
    );

    assert.equal(connectCalls, 0);
    assert.equal(result.rows[0].id, 1);

});

test('checked-out client is not released by authorization', async () => {

    let releaseCalls = 0;

    const db = {
        async connect() {
            throw new Error('ALREADY_CONNECTED');
        },
        async query() {
            return { rows: [] };
        },
        release() {
            releaseCalls++;
        }
    };

    await queryEventAuthorization(
        db, 'SELECT 1', []
    );

    assert.equal(releaseCalls, 0);

});

test('checked-out client remains caller-owned on timeout', async () => {

    let releaseCalls = 0;

    const db = {
        async connect() {
            throw new Error('ALREADY_CONNECTED');
        },
        async query() {
            return new Promise(resolve => {
                setTimeout(
                    () => resolve({ rows: [] }),
                    150
                );
            });
        },
        release() {
            releaseCalls++;
        }
    };

    await assert.rejects(
        queryEventAuthorization(
            db,
            'SELECT 1',
            [],
            { timeoutMs: 100 }
        ),
        { code: 'DATABASE_TIMEOUT' }
    );

    assert.equal(releaseCalls, 0);

    await new Promise(resolve => {
        setTimeout(resolve, 100);
    });

    assert.equal(releaseCalls, 0);

});

test('checked-out client remains caller-owned on database error', async () => {

    let releaseCalls = 0;

    const db = {
        async connect() {
            throw new Error('ALREADY_CONNECTED');
        },
        async query() {
            const error = new Error(
                'statement timeout'
            );
            error.code = '57014';
            throw error;
        },
        release() {
            releaseCalls++;
        }
    };

    await assert.rejects(
        queryEventAuthorization(
            db, 'SELECT 1', []
        ),
        { code: 'DATABASE_TIMEOUT' }
    );

    assert.equal(releaseCalls, 0);

});