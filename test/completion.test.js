'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../src/dialect/mysql');
const { analyze, complete, resolveAt } = require('../src/completion');

const B = '`';
const COLUMNS = {
    'app.tarif': [{ name: 'id', type: 'int' }, { name: 'beitrag', type: 'decimal(10,2)' }],
    'app.kunde': [{ name: 'id', type: 'int' }, { name: 'name', type: 'varchar(50)' },
        { name: 'order', type: 'int' }],
    'other.x': [{ name: 'xc', type: 'int' }],
};
const catalog = {
    defaultSchema: 'app',
    schemas: async () => ['app', 'other'],
    tables: async s => ({
        app: [{ name: 'tarif', kind: 'table' }, { name: 'kunde', kind: 'table' }, { name: 'my table', kind: 'view' }],
        other: [{ name: 'x', kind: 'table' }],
    })[s] || null,
    columns: async (s, t) => COLUMNS[s + '.' + t] || null,
};

/** `|` marks the cursor. */
async function run(sql, o) {
    const offset = sql.indexOf('|');
    const text = sql.replace('|', '');
    const ctx = analyze(text, offset, d);
    const res = await complete(ctx, catalog, d, o);
    const names = res.items.filter(i => i.kind !== 'keyword' && i.kind !== 'function')
        .sort((a, b) => (a.sortText < b.sortText ? -1 : 1)).map(i => `${i.kind}:${i.label}`);
    return { ctx, res, names };
}

test('alias after the cursor: SELECT t. FROM tarif t offers only tarif columns', async () => {
    const { ctx, names } = await run('SELECT t.| FROM tarif t');
    assert.strictEqual(ctx.mode, 'member');
    assert.deepStrictEqual(names, ['column:beitrag', 'column:id']);
});

test('tables after FROM and JOIN, schemas too', async () => {
    assert.deepStrictEqual((await run('SELECT * FROM |')).names,
        ['table:kunde', 'view:my table', 'table:tarif', 'schema:app', 'schema:other']);
    assert.strictEqual((await run('SELECT * FROM tarif t JOIN ku|')).ctx.mode, 'table');
    assert.strictEqual((await run('SELECT * FROM tarif t, |')).ctx.mode, 'table');
    assert.deepStrictEqual((await run('SELECT * FROM other.|')).names, ['table:x']);
    assert.strictEqual((await run('UPDATE |')).ctx.mode, 'table');
    assert.strictEqual((await run('INSERT INTO |')).ctx.mode, 'table');
});

test('columns of every table in scope, with aliases', async () => {
    const { ctx, names } = await run('SELECT | FROM tarif t JOIN kunde k ON k.id = t.id');
    assert.strictEqual(ctx.mode, 'column');
    // id comes from both tables
    assert.deepStrictEqual(names.filter(n => n === 'column:id').length, 2);
    assert.ok(names.includes('alias:t') && names.includes('alias:k') && names.includes('column:name'));
    const { res } = await run('SELECT | FROM tarif');
    assert.ok(res.items.some(i => i.kind === 'function' && i.label === 'COUNT'));
    assert.strictEqual((await run('UPDATE tarif SET |')).ctx.mode, 'column');
    assert.ok((await run('INSERT INTO kunde (|) VALUES (1)')).names.includes('column:name'));
    assert.ok((await run('SELECT * FROM tarif ORDER BY |')).names.includes('column:beitrag'));
});

test('CTEs, derived tables and outer scopes', async () => {
    assert.deepStrictEqual((await run('WITH c (a, b) AS (SELECT 1, 2) SELECT c.| FROM c')).names,
        ['column:a', 'column:b']);
    assert.deepStrictEqual((await run('WITH c AS (SELECT id, beitrag AS b FROM tarif) SELECT c.| FROM c')).names,
        ['column:b', 'column:id']);
    assert.deepStrictEqual((await run('SELECT q.| FROM (SELECT id AS kid, k.name FROM kunde k) q')).names,
        ['column:kid', 'column:name']);
    assert.deepStrictEqual((await run('SELECT * FROM tarif WHERE id IN (SELECT k.| FROM kunde k)')).names,
        ['column:id', 'column:name', 'column:order']);
    // correlated subquery: the outer table is visible inside
    assert.deepStrictEqual((await run('SELECT * FROM tarif WHERE EXISTS (SELECT 1 FROM kunde k WHERE ' +
        'k.id = tarif.|)')).names, ['column:beitrag', 'column:id']);
    assert.deepStrictEqual((await run('WITH c AS (SELECT 1 AS one) SELECT * FROM |')).names[0], 'table:c');
});

test('schema.table. and quoted names', async () => {
    assert.deepStrictEqual((await run('SELECT app.tarif.| FROM x')).names, ['column:beitrag', 'column:id']);
    assert.deepStrictEqual((await run(`SELECT ${B}t${B}.| FROM tarif ${B}t${B}`)).names,
        ['column:beitrag', 'column:id']);
    const { res } = await run('SELECT k.| FROM kunde k');
    assert.strictEqual(res.items.find(i => i.label === 'order').insertText, `${B}order${B}`);
    const quoted = await run(`SELECT * FROM ${B}my|`);
    assert.strictEqual(quoted.ctx.quoted, true);
    assert.strictEqual(quoted.ctx.prefix, 'my');
    assert.strictEqual(quoted.res.items.find(i => i.label === 'my table').insertText, `${B}my table${B}`);
    assert.ok(!quoted.res.items.some(i => i.kind === 'keyword'));
});

test('no completion in strings and comments; keywords elsewhere', async () => {
    assert.strictEqual((await run("SELECT 'a|'")).ctx.mode, 'none');
    assert.strictEqual((await run('SELECT 1 -- x|')).ctx.mode, 'none');
    const kw = await run('SEL|');
    assert.strictEqual(kw.ctx.mode, 'keyword');
    assert.strictEqual(kw.ctx.prefix, 'SEL');
    assert.ok(kw.res.items.some(i => i.label === 'SELECT'));
    assert.ok((await run('sel|', { keywordCase: 'lower' })).res.items.some(i => i.label === 'select'));
    // right after a table name comes an alias or a keyword
    assert.strictEqual((await run('SELECT * FROM tarif t |')).ctx.mode, 'keyword');
});

test('metadata that is not loaded marks the list incomplete', async () => {
    const empty = { ...catalog, columns: async () => null, tables: async () => null };
    const ctx = analyze('SELECT t. FROM tarif t', 9, d);
    assert.strictEqual((await complete(ctx, empty, d)).incomplete, true);
});

test('completion stays fast on a large cached schema', async () => {
    const tables = Array.from({ length: 300 }, (_, i) => ({ name: 't' + i, kind: 'table' }));
    const cols = Array.from({ length: 40 }, (_, i) => ({ name: 'c' + i, type: 'int' }));
    const big = { defaultSchema: 's', schemas: async () => ['s'], tables: async () => tables,
        columns: async () => cols };
    const sql = 'SELECT a. FROM t1 a JOIN t2 b ON b.c1 = a.c1 WHERE a.c2 > 5 AND b.c3 IN (SELECT c4 FROM t3)';
    const started = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) {
        await complete(analyze(sql, 9, d), big, d);
        await complete(analyze(sql, sql.length, d), big, d);
    }
    const ms = Number(process.hrtime.bigint() - started) / 1e6 / 40;
    assert.ok(ms < 50, `${ms.toFixed(1)} ms per completion`);
});

test('hover and definition resolve tables and columns', async () => {
    const at = async sql => resolveAt(sql.replace('|', ''), sql.indexOf('|'), catalog, d);
    assert.deepStrictEqual(await at('SELECT t.beit|rag FROM tarif t'),
        { kind: 'column', schema: 'app', table: 'tarif', info: COLUMNS['app.tarif'][1] });
    assert.strictEqual((await at('SELECT * FROM tar|if t')).name, 'tarif');
    assert.strictEqual((await at('SELECT na|me FROM kunde')).table, 'kunde');
    assert.strictEqual((await at('SELECT k|.id FROM kunde k')).name, 'kunde');
    assert.strictEqual((await at('SELECT * FROM other.|x')).schema, 'other');
    assert.strictEqual((await at('SELECT app.kunde.na|me FROM kunde')).kind, 'column');
    assert.strictEqual(await at('SELECT q.ki|d FROM (SELECT id AS kid FROM kunde) q'), null);
    assert.strictEqual(await at('SELECT nothing| FROM kunde'), null);
    assert.strictEqual(await at("SELECT 'tar|if'"), null);
});
