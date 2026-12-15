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

test('manual mode turns auto-commit off and counts statements until commit', async () => {
    const dialect = { ...require('../src/dialect/mysql'), connect: fakeDialect().connect };
    const sent = [];
    dialect.connect = async () => ({ closed: false, version: '8.4.0', flavor: 'mysql',
        query: async sql => { sent.push(sql); return []; }, async close() { this.closed = true; }, destroy() {} });
    const s = new Session({ name: 'x', host: 'h', user: 'u', savePassword: true, connectTimeout: 5, ssl: {} },
        dialect, { secret: async () => '' });
    const k = 'file:///a.sql';
    await s.setManual(k, true);
    await s.consoleConnection(k);
    assert.ok(sent.includes('SET autocommit = 0'));
    s.noteStatement(k, null, false);
    s.noteStatement(k, null, true); // a SELECT changes nothing
    s.noteStatement(k, null, false);
    assert.deepStrictEqual(s.txState(k), { manual: true, pending: 2, open: true });
    assert.strictEqual(s.pendingTotal(), 2);
    await s.commit(k);
    assert.strictEqual(sent[sent.length - 1], 'COMMIT');
    assert.deepStrictEqual(s.txState(k), { manual: true, pending: 0, open: false });
    s.noteStatement(k, null, false);
    s.noteStatement(k, 'implicit-commit', false);
    assert.strictEqual(s.txState(k).pending, 0);
    await s.setManual(k, false);
    assert.strictEqual(sent[sent.length - 1], 'SET autocommit = 1');
});

test('in auto mode only an explicit START TRANSACTION opens a transaction', async () => {
    const dialect = fakeDialect();
    const s = new Session({ name: 'x', host: 'h', user: 'u', savePassword: true, connectTimeout: 5, ssl: {} },
        dialect, { secret: async () => '' });
    const k = 'file:///b.sql';
    await s.consoleConnection(k);
    s.noteStatement(k, null, false);
    assert.strictEqual(s.txState(k).pending, 0);
    s.noteStatement(k, 'begin', true);
    s.noteStatement(k, null, false);
    assert.deepStrictEqual(s.txState(k), { manual: false, pending: 1, open: true });
    s.noteStatement(k, 'end', true);
    assert.strictEqual(s.txState(k).open, false);
});
