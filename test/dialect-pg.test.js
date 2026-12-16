'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../src/dialect/pg');
const { tokenize } = require('../src/tokenizer');
const { split } = require('../src/splitter');
const { findParams } = require('../src/params');

const tok = sql => tokenize(sql, d.lex);

test('quoting: double quotes, standard strings, lower-case folding', () => {
    assert.strictEqual(d.quoteIdent('a"b'), '"a""b"');
    assert.strictEqual(d.quoteString("it's \\ ok"), "'it''s \\ ok'");
    assert.strictEqual(d.qualify('s', 't'), '"s"."t"');
    assert.strictEqual(d.unquoteIdent('"A""b"'), 'A"b');
    assert.strictEqual(d.unquoteIdent('Users'), 'users');
    assert.deepStrictEqual(['users', 'Users', 'user', 'name', 'a b', '1x'].map(d.writeIdent),
        ['users', '"Users"', '"user"', 'name', '"a b"', '"1x"']);
    assert.strictEqual(d.routineRef('s', 'f(x integer, y text)'), '"s"."f"(x integer, y text)');
    assert.strictEqual(d.sqlLiteral({ hex: '00ff' }), "'\\x00ff'::bytea");
    assert.strictEqual(d.sqlLiteral('12.50', true), '12.50');
    assert.strictEqual(d.sqlLiteral(null), 'NULL');
});

test('lexer: dollar quotes, E strings, $n parameters, casts', () => {
    const t = tok("SELECT $1::int, E'a\\'b', $tag$ x; 'y' $tag$, a$b -- c");
    assert.deepStrictEqual(t.filter(x => x.type !== 'ws').map(x => `${x.type}:${x.text}`), [
        'word:SELECT', 'param:$1', 'op:::', 'word:int', 'punct:,', "string:E'a\\'b'", 'punct:,',
        "string:$tag$ x; 'y' $tag$", 'punct:,', 'word:a$b', 'comment:-- c']);
    const body = 'CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;\nSELECT 2;';
    assert.deepStrictEqual(split(body, d.lex).map(s => s.text.slice(0, 15)), ['CREATE FUNCTION', 'SELECT 2']);
    // a body in the SQL-standard form (PostgreSQL 14) ends at its END
    assert.strictEqual(split('CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END; SELECT 2',
        d.lex).length, 2);
    // `::` casts are no console parameters; `$1` (which cannot run unbound) and `:name` are
    assert.deepStrictEqual(findParams("SELECT x::text, $1, :name, '::no'", d.lex).map(p => p.name), ['$1', ':name']);
    // `#` is an operator, `--` needs no space
    assert.strictEqual(tok('SELECT 1 #2--x').filter(x => x.type === 'comment').length, 1);
});

test('read-only classification', () => {
    for (const sql of ['SELECT 1', 'WITH a AS (SELECT 1) SELECT * FROM a', 'SHOW search_path', 'EXPLAIN SELECT 1',
        'SET search_path TO x', 'VALUES (1)', 'TABLE t', 'BEGIN', 'COMMIT', 'EXPLAIN ANALYZE SELECT 1']) {
        assert.strictEqual(d.isReadOnlyStatement(tok(sql)), true, sql);
    }
    for (const sql of ['UPDATE t SET a = 1', 'DELETE FROM t', 'INSERT INTO t VALUES (1)', 'DROP TABLE t',
        'SELECT * INTO t2 FROM t', 'SELECT * FROM t FOR UPDATE', 'SELECT * FROM t FOR NO KEY UPDATE',
        'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
        'MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE',
        'EXPLAIN ANALYZE DELETE FROM t', 'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE',
        'SET default_transaction_read_only = off', 'SET ROLE admin', 'CALL p()', 'DO $$ BEGIN END $$', 'VACUUM',
        '']) {
        assert.strictEqual(d.isReadOnlyStatement(tok(sql)), false, sql);
    }
});

test('transactions: no implicit commit, BEGIN for manual mode', () => {
    const eff = sql => d.transactionEffect(tok(sql));
    assert.deepStrictEqual(['BEGIN', 'START TRANSACTION', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'ROLLBACK TO s',
        'CREATE TABLE t (a int)', 'COMMIT PREPARED \'x\''].map(eff),
    ['begin', 'begin', 'end', 'end', 'end', 'end', null, null, null]);
    assert.strictEqual(d.setAutocommit(false), null);
    assert.strictEqual(d.beginStatement(), 'BEGIN');
    assert.strictEqual(d.useSchema('app'), 'SET search_path TO "app", public');
    assert.strictEqual(d.useSchema('public'), 'SET search_path TO "public"');
    assert.deepStrictEqual(["SET search_path TO app, public", 'SET search_path = "My"', "SET SCHEMA 'x'",
        'SET SESSION search_path TO a', 'SET search_path TO DEFAULT', 'SET work_mem = 1'].map(s => d.parseUse(tok(s))),
    ['app', 'My', 'x', 'a', null, null]);
});

test('paging: LIMIT, FETCH FIRST and data-modifying CTEs', () => {
    assert.strictEqual(d.limitClause('SELECT * FROM t;', 501), 'SELECT * FROM t LIMIT 501');
    assert.strictEqual(d.limitClause('SELECT * FROM t FETCH FIRST 3 ROWS ONLY', 501), null);
    assert.strictEqual(d.limitClause('SELECT * FROM t OFFSET 5', 501), null);
    assert.strictEqual(d.limitClause('WITH d AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM d', 5), null);
    assert.strictEqual(d.pageQuery('SELECT a, b FROM t ORDER BY a', { limit: 10, offset: 20,
        orderBy: [{ index: 1, desc: true }] }), 'SELECT a, b FROM t\nORDER BY 2 DESC LIMIT 10 OFFSET 20');
    assert.strictEqual(d.pageQuery('SELECT a FROM t', { limit: 10, where: 'a > 1' }),
        'SELECT * FROM (\nSELECT a FROM t\n) AS q\nWHERE a > 1\nLIMIT 10');
    assert.strictEqual(d.isDmlWithoutWhere(tok('DELETE FROM t')), true);
});

test('editing statements use $n parameters', () => {
    assert.deepStrictEqual(d.insertRow('s', 't', [{ column: 'a', value: '1' }, { column: 'b', isDefault: true },
        { column: 'c', value: null }]), { sql: 'INSERT INTO "s"."t" ("a", "c") VALUES ($1, $2)', values: ['1', null] });
    assert.deepStrictEqual(d.insertRow('s', 't', [{ column: 'id', isDefault: true }]),
        { sql: 'INSERT INTO "s"."t" DEFAULT VALUES', values: [] });
    const up = d.updateRow('s', 't', [{ column: 'a', value: 'x' }, { column: 'b', isDefault: true },
        { column: 'c', value: 'y' }], [{ column: 'id', value: '7' }, { column: 'k', value: 'z' }]);
    assert.deepStrictEqual(up, { sql: 'UPDATE "s"."t" SET "a" = $1, "b" = DEFAULT, "c" = $2 WHERE "id" = $3 AND ' +
        '"k" = $4', values: ['x', 'y', '7', 'z'] });
    assert.deepStrictEqual(d.deleteRow('s', 't', [{ column: 'id', value: '7' }]),
        { sql: 'DELETE FROM "s"."t" WHERE "id" = $1', values: ['7'] });
    assert.strictEqual(d.insertRowsSql('s', 't', ['a', 'b'], 2),
        'INSERT INTO "s"."t" ("a", "b") VALUES ($1, $2), ($3, $4)');
    assert.strictEqual(d.previewSql(up.sql, [Buffer.from([1, 2]), "it's", null, '1']),
        'UPDATE "s"."t" SET "a" = \'\\x0102\', "b" = DEFAULT, "c" = \'it\'\'s\' WHERE "id" = NULL AND "k" = \'1\'');
});

test('value checks by column type', () => {
    const c = type => ({ type });
    const bad = (type, v) => d.checkValue(c(type), v);
    assert.strictEqual(bad('integer', '2147483647'), null);
    assert.match(bad('integer', '2147483648'), /Out of range/);
    assert.match(bad('smallint', '1.5'), /whole number/);
    assert.strictEqual(bad('bigint', '-9223372036854775808'), null);
    assert.strictEqual(bad('numeric(5,2)', '123.456'), null);
    assert.match(bad('numeric(5,2)', '1234'), /Too many digits/);
    assert.strictEqual(bad('numeric', 'NaN'), null);
    assert.strictEqual(bad('double precision', '-1e-5'), null);
    assert.strictEqual(bad('boolean', 'yes'), null);
    assert.match(bad('boolean', 'maybe'), /boolean/);
    assert.strictEqual(bad('timestamp with time zone', '2024-01-02 03:04:05.123+02'), null);
    assert.strictEqual(bad('timestamp(3) without time zone', 'infinity'), null);
    assert.match(bad('date', '02.01.2024'), /Not a date/);
    assert.strictEqual(bad('time without time zone', '23:59:59.5'), null);
    assert.match(bad('uuid', 'nope'), /UUID/);
    assert.match(bad('jsonb', '{'), /JSON/);
    assert.match(bad('character varying(3)', 'abcd'), /Longer than 3/);
    assert.strictEqual(bad('integer[]', '{1,2}'), null);
    assert.match(d.checkValue({ type: 'mood', enumValues: ['sad', 'ok'] }, 'angry'), /Not one of sad, ok/);
    assert.deepStrictEqual(d.parseColumnType('numeric(10,2)[]'), { base: 'numeric', args: '10,2', array: true });
    assert.deepStrictEqual(['bytea', 'jsonb', 'boolean', 'boolean[]', 'text', 'integer']
        .map(type => d.editKind({ type })),
        ['bytes', 'json', 'enum', 'text', 'text', 'text']);
    assert.strictEqual(d.editKind({ type: 'integer', generated: true }), 'none');
    assert.deepStrictEqual(d.enumValues({ type: 'boolean' }), ['true', 'false']);
    assert.strictEqual(d.enumValues('enum(\'a\')'), null);
});

test('SSL modes', () => {
    assert.strictEqual(d.sslOptions({ mode: 'disabled' }), false);
    assert.deepStrictEqual(d.sslOptions({ mode: 'required' }), { rejectUnauthorized: false });
    const ca = d.sslOptions({ mode: 'verify-ca' });
    assert.strictEqual(ca.rejectUnauthorized, true);
    assert.strictEqual(ca.checkServerIdentity(), undefined);
    assert.deepStrictEqual(d.sslOptions({ mode: 'verify-full' }), { rejectUnauthorized: true });
});

test('errors: SQLSTATE, detail and hint, cancel', () => {
    const e = Object.assign(new Error('duplicate key value'), { severity: 'ERROR', code: '23505',
        detail: 'Key (id)=(1) already exists.', sqlLine: 3, line: '666' });
    assert.deepStrictEqual(d.describeError(e), { message: '[23505] duplicate key value\nDetail: Key (id)=(1) ' +
        'already exists.', line: 3, cancelled: false, authFailed: false, duplicateColumn: false, code: '23505' });
    assert.strictEqual(d.describeError({ severity: 'ERROR', code: '57014', message: 'x' }).cancelled, true);
    assert.strictEqual(d.describeError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })).message,
        'ECONNREFUSED: refused');
});

test('formatting keeps $n and function bodies', () => {
    assert.strictEqual(d.formatStatement('select a from t where id = $1 and x = :x'),
        'SELECT\n    a\nFROM\n    t\nWHERE\n    id = $1\n    AND x = :x');
    assert.strictEqual(d.keepFormatting('CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 1 $$'), true);
    assert.strictEqual(d.keepFormatting('DO $$ BEGIN END $$'), true);
    assert.strictEqual(d.keepFormatting('CREATE TABLE t (a int)'), false);
});
