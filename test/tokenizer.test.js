'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { tokenize, significant } = require('../src/tokenizer');
const { lex } = require('../src/dialect/mysql');

test('classifies tokens', () => {
    const t = significant(tokenize("SELECT `a b`, 'x', 1.5e-3, @v, :p, ? FROM t WHERE a<>b # c", lex));
    assert.deepStrictEqual(t.map(x => x.type), ['word', 'ident', 'punct', 'string', 'punct', 'number', 'punct',
        'variable', 'punct', 'param', 'punct', 'param', 'word', 'word', 'word', 'word', 'op', 'word']);
    assert.strictEqual(t.find(x => x.type === 'op').text, '<>');
});

test('never throws on unterminated input', () => {
    const t = tokenize("SELECT 'abc", lex);
    assert.strictEqual(t[t.length - 1].type, 'string');
    assert.strictEqual(tokenize('/* open', lex)[0].type, 'comment');
});

test('offsets cover the whole input', () => {
    const sql = "SELECT a -- x\n FROM `t` /* y */ WHERE b = 'c'";
    assert.strictEqual(tokenize(sql, lex).map(x => x.text).join(''), sql);
});
