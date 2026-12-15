'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { toCell } = require('../src/values');

test('cells keep exact text, NULL apart from the text NULL, bytes as preview', () => {
    assert.strictEqual(toCell(null), null);
    assert.strictEqual(toCell('NULL'), 'NULL');
    assert.strictEqual(toCell('18446744073709551615'), '18446744073709551615');
    assert.strictEqual(toCell('0000-00-00 00:00:00'), '0000-00-00 00:00:00');
    const png = toCell(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(100)]));
    assert.strictEqual(png.bin, true);
    assert.strictEqual(png.size, 104);
    assert.strictEqual(png.hex.length, 64);
    assert.strictEqual(png.mime, 'image/png');
    assert.strictEqual(toCell(Buffer.from([1])).mime, null);
    assert.strictEqual(toCell(10n), '10');
});
