'use strict';
// Visual explain: JSON plans of MySQL, MariaDB and PostgreSQL read into one tree shape.
const test = require('node:test');
const assert = require('node:assert');
const { parseMysqlPlan, parsePgPlan } = require('../src/dialect/plan');

const MYSQL = {
    query_block: {
        select_id: 1,
        cost_info: { query_cost: '12.50' },
        ordering_operation: {
            using_filesort: true,
            nested_loop: [
                { table: { table_name: 'o', access_type: 'ALL', rows_examined_per_scan: 100,
                    cost_info: { read_cost: '1.00', eval_cost: '10.00', prefix_cost: '11.00' },
                    attached_condition: '(o.total > 10)' } },
                { table: { table_name: 'c', access_type: 'eq_ref', key: 'PRIMARY', rows_examined_per_scan: 1,
                    used_key_parts: ['id'], cost_info: { prefix_cost: '12.50' } } },
            ],
        },
    },
};

test('MySQL: query block, sort, nested loop and tables', () => {
    const { root, maxCost } = parseMysqlPlan(JSON.stringify(MYSQL));
    assert.strictEqual(root.label, 'Query block #1');
    assert.strictEqual(root.cost, 12.5);
    assert.strictEqual(maxCost, 12.5);
    const sort = root.children[0];
    assert.strictEqual(sort.label, 'Ordering operation');
    assert.strictEqual(sort.warn, true, 'file sort is marked');
    const loop = sort.children[0];
    assert.strictEqual(loop.label, 'Nested loop');
    const [o, c] = loop.children;
    assert.strictEqual(o.label, 'o (ALL)');
    assert.strictEqual(o.warn, true, 'full scan is marked');
    assert.strictEqual(o.rows, '100');
    assert.strictEqual(o.cost, 11);
    assert.match(o.detail, /where \(o\.total > 10\)/);
    assert.strictEqual(c.label, 'c (eq_ref)');
    assert.strictEqual(c.warn, false);
    assert.strictEqual(c.detail, 'key PRIMARY');
    assert.ok(c.props.some(([k, v]) => k === 'used_key_parts' && v === 'id'));
});

test('MariaDB: rows and a filesort wrapper', () => {
    const plan = { query_block: { select_id: 1, filesort: { sort_key: 't.a', temporary_table: {
        table: { table_name: 't', access_type: 'ALL', rows: 5, filtered: 100 } } } } };
    const { root } = parseMysqlPlan(JSON.stringify(plan));
    const table = root.children[0].children[0].children[0];
    assert.strictEqual(table.label, 't (ALL)');
    assert.strictEqual(table.rows, '5');
});

test('MySQL format version 2: operations and inputs', () => {
    const plan = { query: '/* select#1 */ select …', operation: 'Nested loop inner join', estimated_total_cost: 3.5,
        estimated_rows: 2, inputs: [{ operation: 'Table scan on a', estimated_total_cost: 1, estimated_rows: 2 },
            { operation: 'Single-row index lookup on b using PRIMARY (id = a.b_id)', estimated_total_cost: 0.35,
                estimated_rows: 1 }] };
    const { root } = parseMysqlPlan(JSON.stringify(plan));
    assert.strictEqual(root.label, 'Nested loop inner join');
    assert.strictEqual(root.cost, 3.5);
    assert.deepStrictEqual(root.children.map(n => n.label), ['Table scan on a',
        'Single-row index lookup on b using PRIMARY (id = a.b_id)']);
    assert.strictEqual(root.children[0].warn, true);
});

test('PostgreSQL: node types, relations, conditions and costs', () => {
    const plan = [{ Plan: { 'Node Type': 'Hash Join', 'Total Cost': 40.5, 'Plan Rows': 120,
        'Hash Cond': '(o.customer_id = c.id)', Plans: [
            { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Alias: 'o', 'Total Cost': 20, 'Plan Rows': 1000,
                Filter: '(total > 10)' },
            { 'Node Type': 'Index Scan', 'Relation Name': 'customer', Alias: 'customer', 'Index Name': 'customer_pkey',
                'Total Cost': 8.3, 'Plan Rows': 1, Output: ['id', 'name'] }] }, 'Planning Time': 0.2 }];
    const { root, maxCost } = parsePgPlan(JSON.stringify(plan));
    assert.strictEqual(root.label, 'Hash Join');
    assert.strictEqual(root.detail, '(o.customer_id = c.id)');
    assert.strictEqual(maxCost, 40.5);
    assert.ok(root.props.some(([k, v]) => k === 'Planning Time' && v === '0.2 ms'));
    const [scan, idx] = root.children;
    assert.strictEqual(scan.label, 'Seq Scan on orders o');
    assert.strictEqual(scan.warn, true);
    assert.strictEqual(scan.rows, '1000');
    assert.strictEqual(idx.label, 'Index Scan on customer using customer_pkey');
    assert.ok(idx.props.some(([k, v]) => k === 'Output' && v === 'id, name'));
});

test('something that is not a plan is an error', () => {
    assert.throws(() => parsePgPlan('[]'), /no plan/);
    assert.throws(() => parseMysqlPlan('not json'));
});
