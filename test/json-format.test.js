'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { formatJson, looksLikeJson } = require('../src/json-format');

test('indents objects and arrays and keeps numbers exactly', () => {
    const src = '{"id":18446744073709551615,"d":12345678901234567890.1234567890,"a":[1,{"b":null}],"e":{},"f":[]}';
    assert.strictEqual(formatJson(src), [
        '{',
        '  "id": 18446744073709551615,',
        '  "d": 12345678901234567890.1234567890,',
        '  "a": [',
        '    1,',
        '    {',
        '      "b": null',
        '    }',
        '  ],',
        '  "e": {},',
        '  "f": []',
        '}',
    ].join('\n'));
});

test('strings with brackets, commas and escapes are copied as they are', () => {
    assert.strictEqual(formatJson('["a,b", "x\\"]y", "{"]'), '[\n  "a,b",\n  "x\\"]y",\n  "{"\n]');
});

test('anything that is not well-formed JSON comes back unchanged', () => {
    for (const bad of ['{"a":}', '[1,]', '{"a" 1}', '[1 2]', '{', 'nope', '{"a":1}}', '[NaN]', '[01]']) {
        assert.strictEqual(formatJson(bad), bad, bad);
    }
    assert.strictEqual(formatJson('"just a string"'), '"just a string"');
    assert.ok(looksLikeJson(' {"a":1} '));
    assert.ok(!looksLikeJson('plain'));
});
