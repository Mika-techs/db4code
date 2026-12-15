'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { MetadataCache } = require('../src/metadata');

function fakeDialect(calls) {
    const level = name => async (db, schema) => {
        calls.push(`${name}:${schema}`);
        await new Promise(r => setImmediate(r));
        if (schema === 'bad') {
            throw new Error('nope');
        }
        return [{ table: 't1', name: 'a' }, { table: 't2', name: 'b' }];
    };
    return {
        listSchemas: async () => { calls.push('schemas'); return [{ name: 's' }]; },
        listTables: level('tables'), listColumns: level('columns'), listIndexes: level('indexes'),
        listForeignKeys: level('fks'), listRoutines: level('routines'), listTriggers: level('triggers'),
        listEvents: level('events'),
    };
}

test('one query per level and schema, shared by concurrent callers', async () => {
    const calls = [];
    const m = new MetadataCache(fakeDialect(calls), async () => ({}));
    const [a, b] = await Promise.all([m.forTable('s', 't1', 'columns'), m.forTable('s', 't2', 'columns')]);
    assert.deepStrictEqual(a.map(x => x.name), ['a']);
    assert.deepStrictEqual(b.map(x => x.name), ['b']);
    await m.level('s', 'tables');
    await m.level('s', 'tables');
    assert.deepStrictEqual(calls, ['columns:s', 'tables:s']);
    assert.strictEqual(await m.peek('other', 'tables'), null);
});

test('failed loads are retried, invalidation reloads', async () => {
    const calls = [];
    const m = new MetadataCache(fakeDialect(calls), async () => ({}));
    await assert.rejects(m.level('bad', 'tables'));
    await assert.rejects(m.level('bad', 'tables'));
    assert.strictEqual(calls.length, 2);
    await m.level('s', 'tables');
    await m.level('s', 'columns');
    m.invalidateTable('s');
    await m.level('s', 'tables');
    await m.level('s', 'columns');
    assert.deepStrictEqual(calls.slice(2), ['tables:s', 'columns:s', 'columns:s']);
    m.invalidate();
    await m.schemas();
    await m.schemas();
    assert.strictEqual(calls.filter(c => c === 'schemas').length, 1);
});

test('peeking never queries', async () => {
    const calls = [];
    const m = new MetadataCache(fakeDialect(calls), async () => ({}));
    assert.strictEqual(m.peekSchemas(), null);
    assert.strictEqual(await m.peek('s', 'columns'), null);
    assert.deepStrictEqual(calls, []);
    await m.schemas();
    assert.deepStrictEqual(await m.peekSchemas(), [{ name: 's' }]);
    assert.deepStrictEqual(calls, ['schemas']);
});
