'use strict';
// Following foreign keys from a row, and editability of console results.
const test = require('node:test');
const assert = require('node:assert');
const { referencedTargets, referencingTargets, matchValues, rowOfTable } = require('../src/navigation');
const { sourceTable, resultEditInfo } = require('../src/result-edits');
const mysql = require('../src/dialect/mysql');

const FKS = [
    { table: 'orders', name: 'fk_customer', columns: ['customer_id'], refSchema: 'shop', refTable: 'customer',
        refColumns: ['id'] },
    { table: 'orders', name: 'fk_item', columns: ['item_a', 'item_b'], refSchema: 'shop', refTable: 'item',
        refColumns: ['a', 'b'] },
    { table: 'invoice', name: 'fk_inv_customer', columns: ['cust'], refSchema: 'shop', refTable: 'customer',
        refColumns: ['id'] },
    { table: 'note', name: 'fk_note_customer', columns: ['cust_code'], refSchema: 'shop', refTable: 'customer',
        refColumns: ['code'] },
];

test('referenced: the foreign keys over the column, pointing at the referenced table', () => {
    const t = referencedTargets(FKS, 'orders', 'item_b');
    assert.strictEqual(t.length, 1);
    assert.strictEqual(t[0].table, 'item');
    assert.deepStrictEqual(t[0].pairs, [{ column: 'a', from: 'item_a' }, { column: 'b', from: 'item_b' }]);
    assert.deepStrictEqual(referencedTargets(FKS, 'orders', 'total'), []);
});

test('referencing: keys over the column first, else every key referencing the table', () => {
    assert.deepStrictEqual(referencingTargets(FKS, 'shop', 'customer', 'id').map(t => t.table), ['orders', 'invoice']);
    assert.deepStrictEqual(referencingTargets(FKS, 'shop', 'customer', 'name').map(t => t.table),
        ['orders', 'invoice', 'note']);
    const t = referencingTargets(FKS, 'shop', 'customer', 'code')[0];
    assert.deepStrictEqual(t.pairs, [{ column: 'cust_code', from: 'code' }]);
});

test('matchValues needs every key column and refuses NULL', () => {
    const [t] = referencedTargets(FKS, 'orders', 'item_a');
    assert.deepStrictEqual(matchValues(t, { item_a: '1', item_b: 'x' }).pairs,
        [{ column: 'a', value: '1' }, { column: 'b', value: 'x' }]);
    assert.match(matchValues(t, { item_a: '1' }).error, /does not contain item_b/);
    assert.match(matchValues(t, { item_a: '1', item_b: null }).error, /NULL/);
});

test('rowOfTable takes the columns of the clicked column\'s table, by their table names', () => {
    const cols = [
        { name: 'oid', schema: 'shop', table: 'orders', column: 'id' },
        { name: 'cust', schema: 'shop', table: 'orders', column: 'customer_id' },
        { name: 'cname', schema: 'shop', table: 'customer', column: 'name' },
        { name: 'n', schema: null, table: null, column: null },
    ];
    const r = rowOfTable(cols, ['1', '7', 'Ann', '3'], 1);
    assert.deepStrictEqual(r, { schema: 'shop', table: 'orders', column: 'customer_id',
        values: { id: '1', customer_id: '7' } });
    assert.strictEqual(rowOfTable(cols, ['1', '7', 'Ann', '3'], 3), null);
});

const TABLE = [
    { name: 'id', type: 'int', nullable: false, autoIncrement: true },
    { name: 'name', type: 'varchar(20)', nullable: true },
    { name: 'total', type: 'decimal(10,2)', nullable: false, generated: true },
];
const PK = [{ name: 'PRIMARY', primary: true, unique: true, columns: ['id'] }];

test('sourceTable: one table or none', () => {
    assert.deepStrictEqual(sourceTable([{ schema: 's', table: 't', column: 'a' }, { table: null }]),
        { schema: 's', table: 't' });
    assert.strictEqual(sourceTable([{ schema: 's', table: 't', column: 'a' }, { schema: 's', table: 'u',
        column: 'b' }]), null);
    assert.strictEqual(sourceTable([{ name: 'x' }]), null);
});

test('a result with the key is editable; aliases write to their table column, computed columns are read-only', () => {
    const columns = [
        { name: 'nr', schema: 's', table: 't', column: 'id' },
        { name: 'label', schema: 's', table: 't', column: 'name' },
        { name: 'again', schema: 's', table: 't', column: 'name' },
        { name: 'x', schema: null, table: null, column: null },
        { name: 'total', schema: 's', table: 't', column: 'total' },
    ];
    const info = resultEditInfo({ columns, source: { schema: 's', table: 't' }, tableColumns: TABLE, indexes: PK,
        dialect: mysql });
    assert.strictEqual(info.editable, true);
    assert.deepStrictEqual(info.keyCols, ['id']);
    assert.deepStrictEqual(info.cols.map(c => c && c.source), ['id', 'name', null, null, 'total']);
    assert.strictEqual(info.cols[4].editKind, 'none');
    assert.strictEqual(info.cols[0].key, true);
    assert.deepStrictEqual(info.columns.map(c => c.name), ['id', 'name', 'total']);
});

test('a result without the key, of a view, or on a read-only connection is read-only with a reason', () => {
    const columns = [{ name: 'name', schema: 's', table: 't', column: 'name' }];
    const base = { columns, source: { schema: 's', table: 't' }, tableColumns: TABLE, indexes: PK, dialect: mysql };
    assert.match(resultEditInfo(base).reason, /add id to the query/);
    assert.match(resultEditInfo({ ...base, indexes: [] }).reason, /no primary key/);
    assert.match(resultEditInfo({ ...base, isView: true }).reason, /is a view/);
    assert.match(resultEditInfo({ ...base, readOnlyReason: 'Read-only: x' }).reason, /^Read-only: x$/);
});
