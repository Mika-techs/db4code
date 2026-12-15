'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { History } = require('../src/history');

test('adds, trims, searches and persists', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-')), 'h', 'history.json');
    const h = new History(file, { max: 3, delay: 0 });
    h.add({ connectionId: 'a', sql: 'SELECT 1', ms: 1.4, rows: 1 });
    h.add({ connectionId: 'a', sql: 'select * from tarif', ms: 2, rows: 5 });
    h.add({ connectionId: 'b', sql: 'SELECT * FROM tarif t JOIN x', ms: 3, rows: 0 });
    h.add({ connectionId: 'a', sql: 'UPDATE tarif SET a = 1', ok: false, error: 'boom' });
    assert.strictEqual(h.entries.length, 3);
    assert.deepStrictEqual(h.search('TARIF').map(e => e.connectionId), ['a', 'b', 'a']);
    assert.deepStrictEqual(h.search('tarif join').map(e => e.sql), ['SELECT * FROM tarif t JOIN x']);
    assert.strictEqual(h.search('', 'a').length, 2);
    assert.strictEqual(h.search('', 'a')[1].ms, 2);

    const again = new History(file, { max: 3 });
    assert.strictEqual(again.search('').length, 3);
    assert.strictEqual(again.search('')[0].ok, false);
});

test('a broken file starts empty', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-')), 'history.json');
    fs.writeFileSync(file, '{oops');
    assert.deepStrictEqual(new History(file).search(''), []);
});
