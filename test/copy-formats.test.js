'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { formatCopy, FORMATS } = require('../src/copy-formats');
const dialect = require('../src/dialect/mysql');

const columns = [
    { name: 'id', numeric: true, schema: 'app', table: 'users' },
    { name: 'name', numeric: false, schema: 'app', table: 'users' },
];
const rows = [
    ['18446744073709551615', 'O\'Hara, "Mac"'],
    ['2', null],
];
const fmt = f => formatCopy(f, columns, rows, dialect);

test('text formats', () => {
    assert.strictEqual(fmt('tsv'), '18446744073709551615\t"O\'Hara, ""Mac"""\n2\t');
    assert.strictEqual(fmt('tsv-header'), 'id\tname\n18446744073709551615\t"O\'Hara, ""Mac"""\n2\t');
    assert.strictEqual(fmt('csv'), 'id,name\n18446744073709551615,"O\'Hara, ""Mac"""\n2,');
    assert.strictEqual(fmt('markdown'), '| id | name |\n| ---: | --- |\n| 18446744073709551615 | O\'Hara, "Mac" |\n' +
        '| 2 | NULL |');
    assert.strictEqual(formatCopy('markdown', [{ name: 'a|b' }], [['x\ny|z']], dialect),
        '| a\\|b |\n| --- |\n| x<br>y\\|z |');
});

test('JSON keeps big numbers exact and strings quoted', () => {
    assert.strictEqual(fmt('json'), '[\n  {"id": 18446744073709551615, "name": "O\'Hara, \\"Mac\\""},\n' +
        '  {"id": 2, "name": null}\n]');
    assert.strictEqual(formatCopy('json', [{ name: 'd', numeric: true }], [['00012']], dialect),
        '[\n  {"d": "00012"}\n]');
});

test('SQL formats use the dialect for names and literals', () => {
    assert.strictEqual(fmt('sql-insert'),
        "INSERT INTO `app`.`users` (`id`, `name`) VALUES (18446744073709551615, 'O''Hara, \"Mac\"');\n" +
        'INSERT INTO `app`.`users` (`id`, `name`) VALUES (2, NULL);');
    assert.strictEqual(formatCopy('sql-in', [columns[0]], [['1'], ['2']], dialect), '(1, 2)');
    assert.strictEqual(fmt('sql-in'), "((18446744073709551615, 'O''Hara, \"Mac\"'), (2, NULL))");
    const bin = [{ name: 'b', numeric: false }];
    assert.strictEqual(formatCopy('sql-insert', bin, [[{ bin: true, size: 2, hex: '0aff' }]], dialect),
        "INSERT INTO `my_table` (`b`) VALUES (X'0aff');");
    assert.throws(() => formatCopy('sql-in', bin, [[{ bin: true, size: 40, hex: '00' }]], dialect), /no longer/);
    assert.strictEqual(formatCopy('tsv', bin, [[{ bin: true, size: 40, hex: '00' }]], dialect), '0x00…');
    assert.ok(Object.keys(FORMATS).includes('sql-in'));
});
