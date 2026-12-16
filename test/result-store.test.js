'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ResultStore } = require('../src/result-store');

const start = id => ({ type: 'result-start', resultId: id, columns: [{ name: 'a' }], sql: 'SELECT a FROM t' });

test('a new run keeps only pinned results', () => {
    const s = new ResultStore();
    s.add({ type: 'run-start' });
    s.add(start('r1'));
    s.add(start('r2'));
    s.pin('r2', true);
    s.add({ type: 'run-start' });
    s.add(start('r3'));
    assert.deepStrictEqual([...s.results.keys()], ['r2', 'r3']);
    s.close('r2');
    assert.deepStrictEqual(s.snapshot().results.map(r => r.events[0].resultId), ['r3']);
});

test('rows and the end are kept for replay; a reset starts the result over with new columns', () => {
    const s = new ResultStore();
    s.add(start('r1'));
    s.add({ type: 'rows', resultId: 'r1', rows: [['1']] });
    s.add({ type: 'result-end', resultId: 'r1', rowCount: 1, truncated: true });
    assert.strictEqual(s.get('r1').rowCount, 1);
    assert.strictEqual(s.get('r1').truncated, true);
    s.add({ type: 'result-reset', resultId: 'r1', columns: [{ name: 'b' }], orderBy: [{ index: 0, desc: true }],
        where: 'b > 1' });
    const ev = s.get('r1').events;
    assert.strictEqual(ev.length, 1);
    assert.deepStrictEqual(ev[0].columns, [{ name: 'b' }]);
    assert.strictEqual(ev[0].where, 'b > 1');
    assert.strictEqual(ev[0].sql, 'SELECT a FROM t');
});

test('messages are capped', () => {
    const s = new ResultStore();
    for (let i = 0; i < 1005; i++) {
        s.add({ type: 'message', text: String(i) });
    }
    assert.strictEqual(s.messages.length, 1000);
    assert.strictEqual(s.messages[0].text, '5');
});

test('plans are results too; edit info and pending counts are kept per result', () => {
    const s = new ResultStore();
    s.add({ type: 'plan', resultId: 'p1', plan: {}, raw: '{}' });
    s.add(start('r1'));
    s.add({ type: 'result-editable', resultId: 'r1', edit: { editable: true } });
    s.setPending('r1', 3);
    assert.deepStrictEqual(s.unpinnedWithChanges().map(r => r.id), ['r1']);
    s.pin('r1', true);
    assert.deepStrictEqual(s.unpinnedWithChanges(), []);
    s.add({ type: 'result-reset', resultId: 'r1', columns: [{ name: 'a' }] });
    assert.strictEqual(s.get('r1').pending, 0);
    assert.deepStrictEqual(s.snapshot().results.map(r => [r.events[0].type, r.edit]),
        [['plan', null], ['result-start', { editable: true }]]);
});
