'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pickTables, buildDiagram, diagramKey } = require('../src/erd-model');

const tables = ['a', 'b', 'c', 'd'];
const fks = [
    { table: 'b', name: 'fk_ba', columns: ['a_id'], refSchema: 's', refTable: 'a', refColumns: ['id'] },
    { table: 'c', name: 'fk_cx', columns: ['x_id'], refSchema: 'other', refTable: 'x', refColumns: ['id'] },
];
const virtual = [{ schema: 's', table: 'c', columns: ['b_id'], refSchema: 's', refTable: 'b', refColumns: ['id'] }];

test('one selected table brings its neighbours, several only themselves', () => {
    const rel = [...fks.filter(f => f.refSchema === 's'), ...virtual];
    assert.deepStrictEqual(pickTables(tables, null, rel), tables);
    assert.deepStrictEqual(pickTables(tables, ['b'], rel), ['a', 'b', 'c']);
    assert.deepStrictEqual(pickTables(tables, ['a', 'd'], rel), ['a', 'd']);
});

test('nodes mark keys; edges come from foreign keys and virtual relations in the diagram', () => {
    const g = buildDiagram({
        schema: 's', tables: ['a', 'b', 'c'],
        tableInfo: [{ name: 'a', kind: 'table' }, { name: 'b', kind: 'view' }, { name: 'c', kind: 'table' }],
        columns: [{ table: 'a', name: 'id', type: 'int' }, { table: 'b', name: 'a_id', type: 'int' },
            { table: 'c', name: 'b_id', type: 'int' }, { table: 'd', name: 'z', type: 'int' }],
        indexes: [{ table: 'a', primary: true, columns: ['id'] }],
        foreignKeys: fks, virtual,
    });
    assert.deepStrictEqual(g.nodes.map(n => [n.id, n.view, n.columns.map(c => `${c.name}${c.pk ? '+pk' : ''}` +
        `${c.fk ? '+fk' : ''}`)]), [['a', false, ['id+pk']], ['b', true, ['a_id+fk']], ['c', false, ['b_id+fk']]]);
    assert.deepStrictEqual(g.edges.map(e => [e.from, e.to, e.virtual]), [['b', 'a', false], ['c', 'b', true]]);
    assert.strictEqual(diagramKey('c1', 's', ['b', 'a']), diagramKey('c1', 's', ['a', 'b']));
});

test('ELK lays out 150 tables in under 2 s', async () => {
    const ELK = require(path.join(__dirname, '..', 'media', 'vendor', 'elk.bundled.js'));
    const children = Array.from({ length: 150 },
        (_, i) => ({ id: 't' + i, width: 180, height: 24 + 18 * (3 + i % 12) }));
    const edges = [];
    for (let i = 1; i < 150; i++) {
        edges.push({ id: 'e' + i, sources: ['t' + i], targets: ['t' + Math.floor(i / 3)] });
        if (i % 7 === 0) {
            edges.push({ id: 'x' + i, sources: ['t' + i], targets: ['t' + ((i * 13) % 150)] });
        }
    }
    const started = Date.now();
    const res = await new ELK().layout({
        id: 'root',
        layoutOptions: { 'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.spacing.nodeNode': '30',
            'elk.layered.spacing.nodeNodeBetweenLayers': '70',
            'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX' },
        children, edges,
    });
    const ms = Date.now() - started;
    assert.strictEqual(res.children.length, 150);
    assert.ok(res.children.every(c => Number.isFinite(c.x) && Number.isFinite(c.y)));
    assert.ok(ms < 2000, `${ms} ms`);
});
