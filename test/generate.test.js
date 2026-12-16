'use strict';
// Explorer "Generate" templates and the WHERE text used when following a foreign key.
const test = require('node:test');
const assert = require('node:assert');
const mysql = require('../src/dialect/mysql');
const pg = require('../src/dialect/pg');
const { findParams } = require('../src/params');

test('INSERT, UPDATE and DELETE templates use :column parameters (MySQL)', () => {
    assert.strictEqual(mysql.insertTemplate('shop', 'item', ['id', 'name']),
        'INSERT INTO `shop`.`item` (`id`, `name`)\nVALUES (:id, :name)');
    assert.strictEqual(mysql.updateTemplate('shop', 'item', ['name', 'price'], ['id']),
        'UPDATE `shop`.`item`\nSET `name` = :name,\n    `price` = :price\nWHERE `id` = :id');
    assert.strictEqual(mysql.deleteTemplate('shop', 'item', ['a', 'b']),
        'DELETE\nFROM `shop`.`item`\nWHERE `a` = :a\n  AND `b` = :b');
});

test('a column name that is not a plain word gets ? instead of :name', () => {
    const sql = pg.insertTemplate('public', 'Odd', ['id', 'first name']);
    assert.strictEqual(sql, 'INSERT INTO "public"."Odd" ("id", "first name")\nVALUES (:id, ?)');
    // the console finds both placeholders
    assert.deepStrictEqual(findParams(sql, pg.lex).map(p => p.name), [':id', '?1']);
});

test('matchCondition writes literals and IS NULL', () => {
    assert.strictEqual(mysql.matchCondition([{ column: 'id', value: '42', numeric: true },
        { column: 'code', value: "o'k" }]), "`id` = 42 AND `code` = 'o''k'");
    assert.strictEqual(pg.matchCondition([{ column: 'ref', value: null }]), '"ref" IS NULL');
    assert.strictEqual(pg.matchCondition([{ column: 'b', value: { hex: '00ff' } }]), '"b" = \'\\x00ff\'::bytea');
});
