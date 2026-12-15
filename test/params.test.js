'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { findParams, paramNames, substitute } = require('../src/params');
const { lex } = require('../src/dialect/mysql');

test('finds :name and positional ? outside strings, names and comments', () => {
    const sql = "SELECT * FROM t WHERE a = :id AND b = ? AND c = ':no' AND `d?` = ? -- :nope\nAND e = :id";
    const ps = findParams(sql, lex);
    assert.deepStrictEqual(ps.map(p => p.name), [':id', '?1', '?2', ':id']);
    assert.deepStrictEqual(paramNames([ps, findParams('SELECT :other', lex)]), [':id', '?1', '?2', ':other']);
    const out = substitute(sql, ps, { ':id': '42', '?1': "'x'", '?2': 'NULL' });
    assert.strictEqual(out,
        "SELECT * FROM t WHERE a = 42 AND b = 'x' AND c = ':no' AND `d?` = NULL -- :nope\nAND e = 42");
});

test('assignments and CREATE bodies are not parameters', () => {
    assert.deepStrictEqual(findParams('SET @a := 1', lex), []);
    assert.deepStrictEqual(findParams('CREATE PROCEDURE p() BEGIN l1:LOOP LEAVE l1; END LOOP; END', lex), []);
});
