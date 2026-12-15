'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { describeValue, hexDump } = require('../src/value-content');

const col = (name, type, table) => ({ name, type, table });

test('JSON columns open indented, other text as it is', () => {
    const j = describeValue('{"a":[1,2]}', col('js', 'JSON', 'types'), 0);
    assert.deepStrictEqual(j, { kind: 'text', text: '{\n  "a": [\n    1,\n    2\n  ]\n}', language: 'json',
        name: 'types.js-row1.json' });
    const looks = describeValue('[1,2]', col('payload', 'BLOB'), 4);
    assert.strictEqual(looks.language, 'json');
    assert.strictEqual(looks.name, 'payload-row5.json');
    const notJson = describeValue('{not json}', col('t', 'VAR_STRING'), 0);
    assert.deepStrictEqual(notJson, { kind: 'text', text: '{not json}', language: 'plaintext', name: 't-row1.txt' });
    assert.deepStrictEqual(describeValue(null, col('t', 'LONG'), 0), { kind: 'null' });
});

test('bytes keep their ref and get an image extension when they are an image', () => {
    const d = describeValue({ bin: true, size: 10, hex: '89504e47', mime: 'image/png', ref: 'b1' },
        col('img', 'BLOB', 'u/x'), 1);
    assert.deepStrictEqual(d, { kind: 'binary', ref: 'b1', mime: 'image/png', size: 10, name: 'u_x.img-row2.png' });
    assert.strictEqual(describeValue({ bin: true, size: 1, hex: '01', mime: null }, col('b', 'BIT'), 0).name,
        'b-row1.bin');
});

test('hex dump shows offset, bytes and printable text', () => {
    const dump = hexDump(Buffer.from('Hello, hex dump!\x00\x01'));
    assert.strictEqual(dump, '00000000  48 65 6c 6c 6f 2c 20 68  65 78 20 64 75 6d 70 21  |Hello, hex dump!|\n' +
        '00000010  00 01                                             |..|\n');
    assert.match(hexDump(Buffer.alloc(40), 16), /… 24 more bytes not shown\n$/);
});
