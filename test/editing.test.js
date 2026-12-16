'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../src/dialect/mysql');
const { rowIdentity, planChanges, previewText, submitPlan, summarize } = require('../src/editing');

const B = '`';
const cols = [
    { name: 'a', type: 'int', nullable: false, editKind: 'text' },
    { name: 'b', type: 'varchar(10)', nullable: false, editKind: 'text' },
    { name: 'n', type: 'decimal(5,2)', nullable: true, editKind: 'text' },
    { name: 'j', type: 'json', nullable: true, editKind: 'json' },
    { name: 'g', type: 'int', nullable: true, editKind: 'none' },
    { name: 'blob', type: 'blob', nullable: true, editKind: 'bytes' },
];

test('row identity: primary key, else the shortest non-null unique key', () => {
    const c = [{ name: 'a', nullable: false }, { name: 'b', nullable: false }, { name: 'c', nullable: true },
        { name: 'd', nullable: false }];
    const pk = { name: 'PRIMARY', primary: true, unique: true, columns: ['a', 'b'] };
    const uc = { name: 'u_c', primary: false, unique: true, columns: ['c'] };
    const ud = { name: 'u_ad', primary: false, unique: true, columns: ['a', 'd'] };
    const ud1 = { name: 'u_d', primary: false, unique: true, columns: ['d'] };
    const expr = { name: 'u_x', primary: false, unique: true, columns: ['(expression)'] };
    assert.deepStrictEqual(rowIdentity(c, [uc, pk]), { index: 'PRIMARY', columns: ['a', 'b'] });
    assert.deepStrictEqual(rowIdentity(c, [uc, ud, ud1]), { index: 'u_d', columns: ['d'] });
    assert.strictEqual(rowIdentity(c, [uc, expr]), null);
    // a partial unique index (PostgreSQL) holds only for some rows
    assert.strictEqual(rowIdentity(c, [{ ...ud1, partial: true }]), null);
    assert.strictEqual(rowIdentity(c, []), null);
});

const plan = changes => planChanges({
    dialect: d, schema: 's', table: 't', columns: cols, key: ['a', 'b'], changes,
    resolveBytes: cell => (cell.ref === 'gone' ? null : Buffer.from(cell.hex, 'hex')),
});

test('changes become deletes, updates and inserts, in that order', () => {
    const p = plan([
        { kind: 'insert', rowId: 9, row: 3, values: { a: '5', b: 'x', n: { def: true }, j: null } },
        { kind: 'update', rowId: 2, row: 2, key: { a: '2', b: 'y' }, values: { n: '1.50' } },
        { kind: 'delete', rowId: 1, row: 1, key: { a: '1', b: 'z' } },
    ]);
    assert.deepStrictEqual(p.errors, []);
    assert.deepStrictEqual(p.statements.map(s => s.kind), ['delete', 'update', 'insert']);
    assert.deepStrictEqual(p.statements[1].values, ['1.50', '2', 'y']);
    assert.strictEqual(p.statements[1].label, 'row 2 (a = 2, b = y)');
    assert.strictEqual(p.statements[2].sql, `INSERT INTO ${B}s${B}.${B}t${B} (${B}a${B}, ${B}b${B}, ${B}j${B}) ` +
        'VALUES (?, ?, ?)');
    assert.strictEqual(previewText(p.statements, d).split('\n').length, 3);
    assert.strictEqual(summarize([{ kind: 'update' }, { kind: 'update' }, { kind: 'delete' }]),
        '2 updated, 1 deleted');
});

test('values are checked before anything runs', () => {
    const p = plan([
        { kind: 'update', rowId: 1, row: 1, key: { a: '1', b: 'z' }, values: { n: 'abc', j: '{bad' } },
        { kind: 'update', rowId: 2, row: 2, key: { a: '2', b: 'z' }, values: { b: null, g: '1' } },
        { kind: 'update', rowId: 3, row: 3, key: { a: '3' }, values: { n: '1' } },
        { kind: 'insert', rowId: 4, row: 4, values: { blob: { bin: true, size: 99, hex: '00', ref: 'gone' } } },
    ]);
    assert.deepStrictEqual(p.statements, []);
    assert.deepStrictEqual(p.errors.map(e => [e.rowId, e.column]),
        [[1, 'n'], [1, 'j'], [2, 'b'], [2, 'g'], [3, 'b'], [4, 'blob']]);
    assert.match(p.errors[0].message, /^Row 1 \(a = 1, b = z\), n: Not a decimal number/);
});

test('byte values and keys resolve to buffers', () => {
    const p = planChanges({
        dialect: d, schema: 's', table: 't', columns: cols, key: ['blob'],
        changes: [{ kind: 'delete', rowId: 1, row: 1, key: { blob: { bin: true, size: 2, hex: 'abcd' } } }],
        resolveBytes: cell => Buffer.from(cell.hex, 'hex'),
    });
    assert.deepStrictEqual(p.statements[0].values, [Buffer.from([0xab, 0xcd])]);
    assert.strictEqual(p.statements[0].label, 'row 1 (blob = 0xabcd)');
});

function fakeSession(affected) {
    const calls = [];
    return {
        calls,
        dialect: d,
        async change(key, sql, values) {
            calls.push(sql);
            if (sql.startsWith('UPDATE') || sql.startsWith('DELETE') || sql.startsWith('INSERT')) {
                const n = affected.shift();
                if (n instanceof Error) {
                    throw n;
                }
                return { affectedRows: n, insertId: null };
            }
            return { affectedRows: 0, insertId: null };
        },
    };
}

test('submit commits when every statement hits one row', async () => {
    const p = plan([
        { kind: 'delete', rowId: 1, row: 1, key: { a: '1', b: 'z' } },
        { kind: 'update', rowId: 2, row: 2, key: { a: '2', b: 'y' }, values: { n: '1' } },
    ]);
    const s = fakeSession([1, 1]);
    const logged = [];
    const res = await submitPlan({ session: s, key: 'k', statements: p.statements, logSql: sql => logged.push(sql) });
    assert.deepStrictEqual(res, { ok: true, count: 2 });
    assert.strictEqual(s.calls[0], 'START TRANSACTION');
    assert.strictEqual(s.calls[s.calls.length - 1], 'COMMIT');
    assert.ok(logged.every(l => !l.includes("'")), 'values are not logged');
});

test('a row that is gone rolls back the whole submit and says which row', async () => {
    const p = plan([
        { kind: 'delete', rowId: 1, row: 1, key: { a: '1', b: 'z' } },
        { kind: 'update', rowId: 7, row: 2, key: { a: '2', b: 'y' }, values: { n: '1' } },
    ]);
    const s = fakeSession([1, 0]);
    const res = await submitPlan({ session: s, key: 'k', statements: p.statements });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.rowId, 7);
    assert.match(res.message, /^Row 2 \(a = 2, b = y\) was not found\..*\nNothing was saved\.$/s);
    assert.strictEqual(s.calls[s.calls.length - 1], 'ROLLBACK');
    assert.ok(!s.calls.includes('COMMIT'));
});

test('a server error rolls back and names the row', async () => {
    const p = plan([{ kind: 'insert', rowId: 3, row: 5, values: { a: '1', b: 'x' } }]);
    const err = Object.assign(new Error('dup'), { sqlMessage: "Duplicate entry '1-x' for key 'PRIMARY'",
        errno: 1062, sqlState: '23000' });
    const s = fakeSession([err]);
    const res = await submitPlan({ session: s, key: 'k', statements: p.statements });
    assert.strictEqual(res.rowId, 3);
    assert.match(res.message, /^New row 5: \[23000\]\[1062\] Duplicate entry/);
    assert.strictEqual(s.calls[s.calls.length - 1], 'ROLLBACK');
});
