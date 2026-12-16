'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pickTables, buildDiagram, diagramKey } = require('../src/erd-model');
const ErdLayout = require('../media/erd-layout');
const ELK = require(path.join(__dirname, '..', 'media', 'vendor', 'elk.bundled.js'));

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
    const children = Array.from({ length: 150 },
        (_, i) => ({ id: 't' + i, width: 180, height: 24 + 18 * (3 + i % 12) }));
    const edges = [];
    for (let i = 1; i < 150; i++) {
        edges.push({ id: 'e' + i, sources: ['t' + i], targets: ['t' + Math.floor(i / 3)] });
        if (i % 7 === 0) {
            edges.push({ id: 'x' + i, sources: ['t' + i], targets: ['t' + ((i * 13) % 150)] });
        }
    }
    const nodes = children.map(c => ({ id: c.id }));
    const sizes = new Map(children.map(c => [c.id, { w: c.width, h: c.height,
        rows: Array.from({ length: (c.height - 30) / 18 }, (_, j) => 'c' + j) }]));
    const relations = edges.map(e => ({ id: e.id, from: e.sources[0], to: e.targets[0], fromCols: ['c1'],
        toCols: ['c0'] }));
    const started = Date.now();
    const res = await new ELK().layout(ErdLayout.elkGraph(nodes, relations, sizes));
    const ms = Date.now() - started;
    assert.strictEqual(res.children.length, 150);
    assert.ok(res.children.every(c => Number.isFinite(c.x) && Number.isFinite(c.y)));
    assert.ok(ms < 2000, `${ms} ms`);
});

/** Edge segments that pass through a table box other than at its own border. */
function boxHits(routes, children) {
    const hits = [];
    for (const [id, pts] of routes) {
        for (let i = 1; i < pts.length; i++) {
            const [p, q] = [pts[i - 1], pts[i]];
            for (const c of children) {
                if (Math.max(p.x, q.x) > c.x + 1 && Math.min(p.x, q.x) < c.x + c.width - 1 &&
                    Math.max(p.y, q.y) > c.y + 1 && Math.min(p.y, q.y) < c.y + c.height - 1) {
                    hits.push(`${id} through ${c.id}`);
                }
            }
        }
    }
    return hits;
}

test('ELK routes relations from the FK row to the key row without crossing tables', async () => {
    const cols = {
        a: ['id', 'name'], b: ['id', 'a_id', 'x'], c: ['id', 'a_id', 'b_id', 'd_id'], d: ['id', 'a_id'],
        e: ['id', 'c_id', 'a_id', 'd_id'], f: ['id', 'e_id', 'a_id'],
    };
    const nodes = Object.keys(cols).map(id => ({ id }));
    const sizes = new Map(Object.entries(cols).map(([id, rows]) => [id, { w: 140, h: 30 + rows.length * 18, rows }]));
    const edges = [];
    for (const [t, rows] of Object.entries(cols)) {
        for (const r of rows.filter(r => r.endsWith('_id'))) {
            edges.push({ id: `${t}.${r}`, from: t, to: r[0], fromCols: [r], toCols: ['id'] });
        }
    }
    edges.push({ id: 'self', from: 'b', to: 'b', fromCols: ['x'], toCols: ['id'] });
    const graph = ErdLayout.elkGraph(nodes, edges, sizes);
    assert.ok(!graph.edges.some(e => e.id === 'self'));
    const res = await new ELK().layout(graph);
    const routes = ErdLayout.routesOf(res);
    assert.strictEqual(routes.size, edges.length - 1);
    assert.deepStrictEqual(boxHits(routes, res.children), []);
    const pos = new Map(res.children.map(c => [c.id, c]));
    for (const e of edges.filter(x => x.id !== 'self')) {
        const pts = routes.get(e.id);
        const [a, b] = [pos.get(e.from), pos.get(e.to)];
        const fromY = a.y + ErdLayout.anchorY(sizes.get(e.from), e.fromCols[0]);
        assert.deepStrictEqual(pts[0], { x: a.x + a.width, y: fromY });
        assert.deepStrictEqual(pts[pts.length - 1], { x: b.x, y: b.y + ErdLayout.anchorY(sizes.get(e.to), 'id') });
    }
});

test('rounded paths and fallback routes for tables moved by hand', () => {
    assert.strictEqual(ErdLayout.roundedPath([{ x: 0, y: 0 }, { x: 0, y: 0 }]), '');
    assert.strictEqual(ErdLayout.roundedPath([{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 4 }], 6),
        'M 0 0 L 18 0 Q 20 0, 20 2 L 20 4');
    const s = { w: 100, h: 60 };
    // target to the right: out right, vertical channel half way, into the left side
    assert.deepStrictEqual(ErdLayout.fallbackPoints({ x: 0, y: 0 }, s, 10, { x: 300, y: 200 }, s, 210),
        [{ x: 100, y: 10 }, { x: 200, y: 10 }, { x: 200, y: 210 }, { x: 300, y: 210 }]);
    // target below and leaning left: round the left sides
    assert.deepStrictEqual(ErdLayout.fallbackPoints({ x: 50, y: 0 }, s, 10, { x: 0, y: 200 }, s, 210),
        [{ x: 50, y: 10 }, { x: -20, y: 10 }, { x: -20, y: 210 }, { x: 0, y: 210 }]);
});
