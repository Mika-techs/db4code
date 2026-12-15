'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../src/dialect/mysql');
const { tokenize } = require('../src/tokenizer');

const tok = sql => tokenize(sql, d.lex);
const B = '`';

test('quoting', () => {
    assert.strictEqual(d.quoteIdent('a' + B + 'b'), B + 'a' + B + B + 'b' + B);
    assert.strictEqual(d.quoteString("it's \\ ok"), "'it''s \\\\ ok'");
    assert.strictEqual(d.qualify('s', 't'), `${B}s${B}.${B}t${B}`);
    assert.strictEqual(d.unquoteIdent(`${B}x${B}${B}y${B}`), `x${B}y`);
});

test('read-only classification', () => {
    for (const sql of ['SELECT 1', '(SELECT 1) UNION (SELECT 2)', 'SHOW TABLES', 'EXPLAIN SELECT 1', 'USE x',
        'WITH a AS (SELECT 1) SELECT * FROM a', 'SET @a = 1', 'DESCRIBE t']) {
        assert.strictEqual(d.isReadOnlyStatement(tok(sql)), true, sql);
    }
    for (const sql of ['UPDATE t SET a = 1', 'DELETE FROM t', 'INSERT INTO t VALUES (1)', 'DROP TABLE t',
        "SELECT * FROM t INTO OUTFILE '/tmp/x'", 'SELECT * FROM t FOR UPDATE', 'SET PASSWORD = \'x\'',
        'WITH a AS (SELECT 1) DELETE FROM t', 'CALL p()', 'SET GLOBAL x = 1', '']) {
        assert.strictEqual(d.isReadOnlyStatement(tok(sql)), false, sql);
    }
});

test('DML without WHERE', () => {
    assert.strictEqual(d.isDmlWithoutWhere(tok('UPDATE t SET a = 1')), true);
    assert.strictEqual(d.isDmlWithoutWhere(tok('DELETE FROM t')), true);
    assert.strictEqual(d.isDmlWithoutWhere(tok('DELETE FROM t WHERE id = 1')), false);
    assert.strictEqual(d.isDmlWithoutWhere(tok('UPDATE t SET a = (SELECT 1 FROM u WHERE x)')), true);
    assert.strictEqual(d.isDmlWithoutWhere(tok('SELECT 1')), false);
});

test('auto-limit', () => {
    assert.strictEqual(d.limitClause('SELECT * FROM t;', 500), 'SELECT * FROM t LIMIT 500');
    assert.strictEqual(d.limitClause('SELECT * FROM t LIMIT 10', 500), null);
    assert.strictEqual(d.limitClause('SELECT * FROM (SELECT * FROM u LIMIT 1) x', 5),
        'SELECT * FROM (SELECT * FROM u LIMIT 1) x LIMIT 5');
    assert.strictEqual(d.limitClause('SELECT * FROM t FOR UPDATE', 5), null);
    assert.strictEqual(d.limitClause('SHOW TABLES', 5), null);
    assert.strictEqual(d.limitClause('UPDATE t SET a = 1', 5), null);
    assert.strictEqual(d.limitClause('WITH a AS (SELECT 1) SELECT * FROM a', 5),
        'WITH a AS (SELECT 1) SELECT * FROM a LIMIT 5');
    assert.strictEqual(d.limitClause("SELECT 'x' -- note", 5), "SELECT 'x' LIMIT 5");
});

test('USE parsing', () => {
    assert.strictEqual(d.parseUse(tok('USE web_dev')), 'web_dev');
    assert.strictEqual(d.parseUse(tok(`use ${B}my db${B}`)), 'my db');
    assert.strictEqual(d.parseUse(tok('SELECT 1')), null);
});

test('SSL options per mode', () => {
    assert.strictEqual(d.sslOptions({ mode: 'disabled' }), undefined);
    assert.deepStrictEqual(d.sslOptions({ mode: 'required' }), { rejectUnauthorized: false });
    assert.deepStrictEqual(d.sslOptions({ mode: 'preferred' }), { rejectUnauthorized: false });
    // mysql2 checks the host name only with verifyIdentity; checkServerIdentity is ignored
    assert.deepStrictEqual(d.sslOptions({ mode: 'verify-full' }), { rejectUnauthorized: true, verifyIdentity: true });
    assert.deepStrictEqual(d.sslOptions({ mode: 'verify-ca' }), { rejectUnauthorized: true, verifyIdentity: false });
});

test('verify-full refuses an IP address before connecting', async () => {
    await assert.rejects(d.connect({ host: '10.0.0.1', user: 'u', ssl: { mode: 'verify-full' } }),
        /verify-full needs the host name/);
});

test('typeCast keeps numbers as strings, JSON as text, BIT as bytes', () => {
    const field = (type, value) => ({ type, string: () => value, buffer: () => Buffer.from([1]) });
    assert.strictEqual(d.typeCast(field('LONGLONG', '18446744073709551615')), '18446744073709551615');
    assert.strictEqual(d.typeCast(field('NEWDECIMAL', '12345678901234567890.1234567890')),
        '12345678901234567890.1234567890');
    assert.strictEqual(d.typeCast(field('DOUBLE', '0.1')), '0.1');
    assert.strictEqual(d.typeCast(field('JSON', '{"a":1}')), '{"a":1}');
    assert.deepStrictEqual(d.typeCast(field('BIT')), Buffer.from([1]));
    assert.strictEqual(d.typeCast(field('VARCHAR'), () => 'next'), 'next');
});

test('error description maps the line and spots cancellation', () => {
    const e = d.describeError({ sqlMessage: "You have an error near 'x' at line 3", sqlState: '42000', errno: 1064 });
    assert.strictEqual(e.line, 3);
    assert.match(e.message, /^\[42000\]\[1064\]/);
    assert.strictEqual(d.describeError({ sqlMessage: 'Query execution was interrupted', errno: 1317 }).cancelled, true);
    assert.strictEqual(d.describeError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }).line, null);
});

test('closing on purpose is not reported as a lost connection, even if the driver errors while ending', async () => {
    const { EventEmitter } = require('events');
    const raw = new EventEmitter();
    raw.destroyed = 0;
    raw.destroy = () => { raw.destroyed++; };
    raw.end = () => raw.emit('error',
        Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' }));
    const conn = new d.MysqlConnection(raw, '8.4.0');
    const reported = [];
    conn.onClose = err => reported.push(err);
    await conn.close(); // resolves although end() never calls back
    assert.deepStrictEqual(reported, []);
    assert.strictEqual(conn.closed, true);
    assert.strictEqual(raw.destroyed, 1);

    const raw2 = new EventEmitter();
    const lost = new d.MysqlConnection(raw2, '8.4.0');
    lost.onClose = err => reported.push(err);
    raw2.emit('error', new Error('reset'));
    assert.strictEqual(reported.length, 1, 'an unexpected error still counts as lost');
});

test('pageQuery limits, offsets, sorts by position and filters by wrapping', () => {
    assert.strictEqual(d.pageQuery('SELECT * FROM t;', { limit: 501, offset: 500 }),
        'SELECT * FROM t LIMIT 501 OFFSET 500');
    assert.strictEqual(d.pageQuery('SELECT * FROM t LIMIT 10', { limit: 501 }), 'SELECT * FROM t LIMIT 10');
    assert.strictEqual(d.pageQuery('SELECT * FROM t LIMIT 10', { limit: 501, offset: 500 }), null);
    assert.strictEqual(d.pageQuery('SHOW TABLES', { limit: 5 }), null);
    assert.strictEqual(d.pageQuery('SELECT a, b FROM t -- x', {
        limit: 11, where: "a > 1 -- c", orderBy: [{ index: 1, desc: true }, { index: 0, desc: false }],
    }), 'SELECT * FROM (\nSELECT a, b FROM t\n) AS q\nWHERE a > 1 -- c\nORDER BY 2 DESC, 1\nLIMIT 11');
    assert.strictEqual(d.pageQuery('SELECT * FROM t LIMIT 3', { limit: 11, where: 'x;' }),
        'SELECT * FROM (\nSELECT * FROM t LIMIT 3\n) AS q\nWHERE x\nLIMIT 11');
    // a sort alone replaces the top-level ORDER BY and keeps window and subquery ORDER BYs
    assert.strictEqual(d.pageQuery('SELECT a, ROW_NUMBER() OVER (ORDER BY b) FROM t ORDER BY a, b', {
        limit: 11, orderBy: [{ index: 1, desc: true }],
    }), 'SELECT a, ROW_NUMBER() OVER (ORDER BY b) FROM t\nORDER BY 2 DESC LIMIT 11');
    assert.strictEqual(d.pageQuery('SELECT a FROM t ORDER BY a UNION SELECT b FROM u', {
        limit: 5, orderBy: [{ index: 0, desc: false }],
    }), 'SELECT a FROM t ORDER BY a UNION SELECT b FROM u\nORDER BY 1 LIMIT 5');
    assert.strictEqual(d.pageQuery('SELECT a FROM t LIMIT 3', { limit: 5, orderBy: [{ index: 0, desc: false }] }),
        'SELECT * FROM (\nSELECT a FROM t LIMIT 3\n) AS q\nORDER BY 1\nLIMIT 5');
});

test('transactionEffect knows begin, end and implicit commits', () => {
    const fx = sql => d.transactionEffect(tokenize(sql, d.lex));
    assert.strictEqual(fx('START TRANSACTION READ ONLY'), 'begin');
    assert.strictEqual(fx('begin;'), 'begin');
    assert.strictEqual(fx('BEGIN WORK'), 'begin');
    assert.strictEqual(fx('COMMIT'), 'end');
    assert.strictEqual(fx('rollback work'), 'end');
    assert.strictEqual(fx('ROLLBACK TO SAVEPOINT s1'), null);
    assert.strictEqual(fx('SET autocommit = 1'), 'end');
    assert.strictEqual(fx('SET autocommit = 0'), null);
    assert.strictEqual(fx('CREATE TABLE t (a INT)'), 'implicit-commit');
    assert.strictEqual(fx('TRUNCATE t'), 'implicit-commit');
    assert.strictEqual(fx('UPDATE t SET a = 1 WHERE b = 2'), null);
});

test('edit kinds', () => {
    assert.strictEqual(d.editKind({ type: 'int(11)' }), 'text');
    assert.strictEqual(d.editKind({ type: 'json' }), 'json');
    assert.strictEqual(d.editKind({ type: "enum('a','b')" }), 'enum');
    assert.strictEqual(d.editKind({ type: 'bit(1)' }), 'bits');
    assert.strictEqual(d.editKind({ type: 'varbinary(16)' }), 'bytes');
    assert.strictEqual(d.editKind({ type: 'longblob' }), 'bytes');
    assert.strictEqual(d.editKind({ type: 'point' }), 'none');
    assert.strictEqual(d.editKind({ type: 'int', generated: true }), 'none');
    assert.deepStrictEqual(d.enumValues("enum('a','it''s','x,y')"), ['a', "it's", 'x,y']);
    assert.strictEqual(d.enumValues('varchar(5)'), null);
});

test('value checks follow the column type', () => {
    const ok = (type, v) => assert.strictEqual(d.checkValue({ type }, v), null, `${type} ${v}`);
    const bad = (type, v) => assert.notStrictEqual(d.checkValue({ type }, v), null, `${type} ${v}`);
    ok('int', '-2147483648');
    bad('int', '2147483648');
    bad('int', 'abc');
    bad('int', '1.5');
    ok('bigint unsigned', '18446744073709551615');
    bad('bigint unsigned', '18446744073709551616');
    bad('tinyint unsigned', '-1');
    ok('decimal(5,2)', '123.45');
    ok('decimal(5,2)', '-0.5');
    bad('decimal(5,2)', '1234.5');
    bad('decimal(5,2)', '1,5');
    ok('double', '1e-10');
    bad('double', 'x');
    ok('date', '2024-02-29');
    ok('date', '0000-00-00');
    bad('date', '29.02.2024');
    ok('datetime(6)', '2024-01-01 10:00:00.123456');
    ok('timestamp', '2024-01-01');
    ok('time', '-838:59:59');
    ok('json', '{"a": 12345678901234567890}');
    bad('json', '{a: 1}');
    ok("enum('a','b')", 'b');
    bad("enum('a','b')", 'c');
    ok("set('a','b')", 'a,b');
    ok("set('a','b')", '');
    bad("set('a','b')", 'a,c');
    ok('varchar(3)', '\u{1F600}ab');
    bad('varchar(3)', 'abcd');
    ok('bit(3)', "b'101'");
    ok('bit(3)', '7');
    bad('bit(3)', '8');
    bad('bit(3)', 'x');
    ok('text', 'anything');
});

test('BIT text becomes bytes, other text stays text', () => {
    assert.deepStrictEqual(d.paramValue({ type: 'bit(10)' }, "b'1000000001'"), Buffer.from([0x02, 0x01]));
    assert.deepStrictEqual(d.paramValue({ type: 'bit(1)' }, '1'), Buffer.from([1]));
    assert.deepStrictEqual(d.paramValue({ type: 'bit(16)' }, '0xff'), Buffer.from([0, 0xff]));
    assert.strictEqual(d.paramValue({ type: 'decimal(30,10)' }, '1.5'), '1.5');
});

test('DML for the table editor uses placeholders', () => {
    const key = [{ column: 'a', value: '1' }, { column: 'b b', value: 'x' }];
    assert.deepStrictEqual(d.updateRow('s', 't', [{ column: 'v', value: 'new' }, { column: 'w', isDefault: true }],
        key), {
        sql: `UPDATE ${B}s${B}.${B}t${B} SET ${B}v${B} = ?, ${B}w${B} = DEFAULT ` +
            `WHERE ${B}a${B} = ? AND ${B}b b${B} = ?`,
        values: ['new', '1', 'x'],
    });
    assert.deepStrictEqual(d.deleteRow('s', 't', key).values, ['1', 'x']);
    const ins = d.insertRow('s', 't', [{ column: 'id', isDefault: true }, { column: 'v', value: null }]);
    assert.strictEqual(ins.sql, `INSERT INTO ${B}s${B}.${B}t${B} (${B}v${B}) VALUES (?)`);
    assert.deepStrictEqual(ins.values, [null]);
    assert.strictEqual(d.insertRow('s', 't', [{ column: 'id', isDefault: true }]).sql,
        `INSERT INTO ${B}s${B}.${B}t${B} () VALUES ()`);
});

test('preview writes values in, but not into quoted names', () => {
    const sql = `UPDATE ${B}t?${B} SET ${B}v${B} = ?, ${B}b${B} = ? WHERE ${B}id${B} = ?`;
    assert.strictEqual(d.previewSql(sql, ["it's", Buffer.from([1, 255]), null]),
        `UPDATE ${B}t?${B} SET ${B}v${B} = 'it''s', ${B}b${B} = X'01ff' WHERE ${B}id${B} = NULL`);
    assert.match(d.previewSql('SELECT ?', [Buffer.alloc(100)]), /…' \/\* 100 bytes \*\/$/);
});
