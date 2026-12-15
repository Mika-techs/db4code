'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { toCell, BlobStore } = require('../src/values');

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

test('full bytes stay in the blob store, oldest dropped past the cap', () => {
    const blobs = new BlobStore(10);
    const a = toCell(Buffer.alloc(6, 1), blobs);
    const b = toCell(Buffer.alloc(6, 2), blobs);
    assert.strictEqual(blobs.get(a.ref), null);
    assert.deepStrictEqual(blobs.get(b.ref), Buffer.alloc(6, 2));
    assert.strictEqual(toCell(Buffer.alloc(11), blobs).ref, undefined);
    assert.strictEqual(blobs.bytes, 6);
});
