'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../src/dialect/mysql');
const { formatScript } = require('../src/format');

test('formats statement by statement and keeps what is between them', () => {
    const src = '-- head\nselect a,b from t where id=:id and x=?;\n\nDELIMITER $$\n' +
        'CREATE PROCEDURE p() BEGIN select 1; END$$\nDELIMITER ;\nupdate t set a=1 where b=2';
    const { text, failed } = formatScript(src, d, { keywordCase: 'upper', tabWidth: 2 });
    assert.strictEqual(failed, 0);
    assert.strictEqual(text, '-- head\nSELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  id = :id\n  AND x = ?;\n\n' +
        'DELIMITER $$\nCREATE PROCEDURE p() BEGIN select 1; END$$\nDELIMITER ;\n' +
        'UPDATE t\nSET\n  a = 1\nWHERE\n  b = 2');
});

test('keyword case and numbers stay as written', () => {
    const { text } = formatScript('SELECT 12345678901234567890.123456789 FROM t', d, { keywordCase: 'lower' });
    assert.match(text, /^select\n/);
    assert.match(text, /12345678901234567890\.123456789/);
});

test('names that need quoting', () => {
    assert.strictEqual(d.writeIdent('tarif'), 'tarif');
    assert.strictEqual(d.writeIdent('order'), '`order`');
    assert.strictEqual(d.writeIdent('my table'), '`my table`');
    assert.strictEqual(d.writeIdent('1abc'), '`1abc`');
    assert.strictEqual(d.writeIdent('123'), '`123`');
});
