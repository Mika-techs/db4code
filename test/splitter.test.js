'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { split, statementAt } = require('../src/splitter');
const { lex } = require('../src/dialect/mysql');

const texts = sql => split(sql, lex).map(s => s.text);

test('splits on semicolons and trims', () => {
    assert.deepStrictEqual(texts('SELECT 1;\n  SELECT 2 ;\n\nSELECT 3'), ['SELECT 1', 'SELECT 2', 'SELECT 3']);
});

test('ignores semicolons in strings, identifiers and comments', () => {
    const sql = "SELECT ';', \"a;b\", `x;y` FROM t; -- c;d\nSELECT 'it''s;' # e;f\n; /* g;h */ SELECT 'a\\';b'";
    assert.deepStrictEqual(texts(sql), [
        "SELECT ';', \"a;b\", `x;y` FROM t",
        "-- c;d\nSELECT 'it''s;' # e;f",
        "/* g;h */ SELECT 'a\\';b'",
    ]);
});

test('-- without a following space is not a comment', () => {
    assert.deepStrictEqual(texts('SELECT 1--1;SELECT 2'), ['SELECT 1--1', 'SELECT 2']);
});

test('comment-only chunks produce no statement', () => {
    assert.deepStrictEqual(texts('-- just a comment\n;\n/* x */;'), []);
});

test('DELIMITER lines switch the delimiter', () => {
    const sql = [
        'DELIMITER $$',
        'CREATE PROCEDURE p()',
        'BEGIN',
        '  SELECT 1;',
        '  SELECT 2;',
        'END$$',
        'DELIMITER ;',
        'CALL p();',
    ].join('\n');
    const st = split(sql, lex);
    assert.strictEqual(st.length, 2);
    assert.match(st[0].text, /^CREATE PROCEDURE p\(\)\nBEGIN[\s\S]*END$/);
    assert.strictEqual(st[0].delimiter, '$$');
    assert.strictEqual(st[0].line, 1);
    assert.strictEqual(st[1].text, 'CALL p()');
    assert.strictEqual(st[1].line, 7);
});

test('BEGIN … END bodies stay together without DELIMITER', () => {
    const sql = `CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW
BEGIN
  IF NEW.a < 0 THEN SET NEW.a = 0; END IF;
  SET NEW.b = CASE WHEN NEW.a > 1 THEN 1 ELSE 2 END;
  lbl: LOOP LEAVE lbl; END LOOP;
  CASE NEW.c WHEN 1 THEN SET NEW.d = 1; ELSE SET NEW.d = 2; END CASE;
END;
SELECT 1;`;
    const st = texts(sql);
    assert.strictEqual(st.length, 2);
    assert.match(st[0], /END CASE;\nEND$/);
    assert.strictEqual(st[1], 'SELECT 1');
});

test('START TRANSACTION style BEGIN does not swallow the script', () => {
    assert.deepStrictEqual(texts('BEGIN;\nUPDATE t SET a = 1;\nCOMMIT;'), ['BEGIN', 'UPDATE t SET a = 1', 'COMMIT']);
});

test('MariaDB BEGIN NOT ATOMIC block', () => {
    assert.deepStrictEqual(texts('BEGIN NOT ATOMIC\n SELECT 1;\n SELECT 2;\nEND;\nSELECT 3;'),
        ['BEGIN NOT ATOMIC\n SELECT 1;\n SELECT 2;\nEND', 'SELECT 3']);
});

test('statementAt picks the statement at or just before the cursor', () => {
    const sql = 'SELECT 1;  \nSELECT 2;\n\nSELECT 3';
    const st = split(sql, lex);
    assert.strictEqual(statementAt(st, 3, sql).text, 'SELECT 1');
    assert.strictEqual(statementAt(st, 11, sql).text, 'SELECT 1'); // trailing spaces on the same line
    assert.strictEqual(statementAt(st, sql.indexOf('SELECT 2') + 9, sql).text, 'SELECT 2');
    assert.strictEqual(statementAt(st, sql.indexOf('\n\n') + 1, sql), null); // blank line between statements
});

test('executable comments are statements (mysqldump output)', () => {
    const { split: sp } = require('../src/splitter');
    const { lex: l } = require('../src/dialect/mysql');
    const text = '/*!40101 SET NAMES utf8mb4 */;\n/* plain */;\n/*M!100616 SET NOTE_VERBOSITY=0 */;\nSELECT 1;';
    assert.deepStrictEqual(sp(text, l).map(s => s.text), ['/*!40101 SET NAMES utf8mb4 */',
        '/*M!100616 SET NOTE_VERBOSITY=0 */', 'SELECT 1']);
});
