'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Session } = require('../src/session');
const { lex } = require('../src/dialect/mysql');

function fakeDialect() {
    const opened = [];
    return {
        opened,
        lex,
        describeError: err => ({ message: err.message }),
        async connect() {
            const conn = { closed: false, version: '8.4.0', flavor: 'mysql', query: async () => [],
                async close() { this.closed = true; }, destroy() { this.closed = true; } };
            opened.push(conn);
            return conn;
        },
    };
}

test('disconnect closes every connection and counts, so the explorer can collapse the node', async () => {
    const dialect = fakeDialect();
    const s = new Session({ name: 'x', host: 'h', user: 'u', savePassword: true, connectTimeout: 5, ssl: {} },
        dialect, { secret: async () => '' });
    const statuses = [];
    s.on('status', st => statuses.push(st));
    await s.connect();
    await s.consoleConnection('file:///a.sql');
    assert.strictEqual(s.disconnects, 0);
    await s.disconnect();
    assert.strictEqual(s.disconnects, 1);
    assert.ok(dialect.opened.every(c => c.closed));
    assert.deepStrictEqual(statuses, ['connecting', 'connected', 'disconnected']);
    assert.strictEqual(s.consoles.size, 0);
});
