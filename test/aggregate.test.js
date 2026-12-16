'use strict';
// Sums of selected cells (media/aggregate.js, also loaded by the webviews).
const test = require('node:test');
const assert = require('node:assert');
const { aggregate, summaryText } = require('../media/aggregate');

test('DECIMAL and BIGINT values add up exactly', () => {
    const cells = ['18446744073709551615', '1', '0.10', '0.2'];
    const a = aggregate(cells, cells.map(() => true));
    assert.strictEqual(a.sum, '18446744073709551616.3');
    assert.strictEqual(a.min, '0.10');
    assert.strictEqual(a.max, '18446744073709551615');
    assert.strictEqual(a.count, 4);
    assert.strictEqual(a.approximate, undefined);
});

test('the average is rounded half away from zero', () => {
    assert.strictEqual(aggregate(['1', '2'], [true, true]).avg, '1.5');
    assert.strictEqual(aggregate(['1', '1', '2'], [true, true, true]).avg, '1.333333');
    assert.strictEqual(aggregate(['-1', '-1', '-2'], [true, true, true]).avg, '-1.333333');
    assert.strictEqual(aggregate(['2', '1', '2'], [true, true, true]).avg, '1.666667');
});

test('NULLs and text are counted but not summed; text in numeric-looking form is not a number', () => {
    const a = aggregate([null, '5', 'abc', '7', { def: true }], [true, true, false, false, true]);
    assert.strictEqual(a.count, 3);
    assert.strictEqual(a.values, 1);
    assert.strictEqual(a.sum, '5');
});

test('exponent notation falls back to approximate numbers', () => {
    const a = aggregate(['1.5e3', '500'], [true, true]);
    assert.strictEqual(a.approximate, true);
    assert.strictEqual(a.sum, '2000');
    assert.match(summaryText(['1.5e3', '500'], [true, true]), /^Sum: ≈2000 /);
});

test('the summary needs two cells and shows Count only for text', () => {
    assert.strictEqual(summaryText(['1'], [true]), '');
    assert.strictEqual(summaryText(['a', null, 'b'], [false, false, false]), 'Count: 2');
    assert.strictEqual(summaryText(['-3', '1'], [true, true]), 'Sum: -2 · Avg: -1 · Min: -3 · Max: 1 · Count: 2');
});
