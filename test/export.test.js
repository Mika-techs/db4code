'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const d = require('../src/dialect/mysql');
const { createWriter } = require('../src/export/writers');
const { Output } = require('../src/export/output');
const { CsvParser, guessSeparator, previewCsv } = require('../src/csv');
const { completeStatements } = require('../src/sqlfile');
const { parseIntellijDataSources, normalize } = require('../src/connections');

const B = '`';
const cols = [{ name: 'id', numeric: true }, { name: 'name' }, { name: 'id', numeric: true }, { name: 'b' }];
const rows = [['18446744073709551615', 'a;"b"\nc', '1.50', Buffer.from([0xab, 0xcd])], [null, '', '-2', null]];
const all = (format, o = {}) => {
    const w = createWriter(format, cols, o, d);
    return w.start() + w.rows(rows.slice(0, 1)) + w.rows(rows.slice(1)) + w.end();
};

test('CSV: quoting only when needed, or always; header optional', () => {
    assert.strictEqual(all('csv', { separator: ';' }),
        'id;name;id;b\r\n18446744073709551615;"a;""b""\nc";1.50;0xabcd\r\n;;-2;\r\n');
    assert.strictEqual(all('csv', { separator: ',', header: false, quoteAll: true }).split('\r\n')[1],
        '"";"";"-2";""'.replace(/;/g, ','));
});

test('JSON keeps numbers exact and duplicate names apart', () => {
    const data = all('json');
    assert.match(data, /"id": 18446744073709551615, "name": "a;\\"b\\"\\nc", "id_2": 1.50, "b": "0xabcd"/);
    assert.match(data, /"id": null, "name": "", "id_2": -2, "b": null/);
    assert.strictEqual(createWriter('json', cols, {}, d).end(), ']\n');
});

test('SQL INSERTs come in batches', () => {
    const text = all('sql', { target: d.quoteIdent('t'), batchSize: 1 });
    assert.strictEqual(text.split('INSERT INTO').length - 1, 2);
    assert.match(text, /VALUES\n\(18446744073709551615, 'a;"b"\\nc'|VALUES\n\(18446744073709551615, 'a;"b"/);
    assert.match(text, /X'abcd'\);/);
    const names = `(${B}id${B}, ${B}name${B}, ${B}id${B}, ${B}b${B})`;
    assert.ok(text.includes(`INSERT INTO ${B}t${B} ${names} VALUES\n(NULL, '', -2, NULL);`));
});

test('Markdown escapes pipes and line breaks', () => {
    const w = createWriter('markdown', [{ name: 'a|b' }], {}, d);
    assert.strictEqual(w.start() + w.rows([['x|y\nz']]), '| a\\|b |\n| --- |\n| x\\|y z |\n');
});

test('output encodings', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-test-'));
    try {
        for (const [enc, expected] of [['utf8', 'äö€'], ['utf8-bom', '\ufeffäö€']]) {
            const out = new Output(path.join(dir, enc), enc);
            await out.write('äö€');
            await out.close();
            assert.strictEqual(fs.readFileSync(path.join(dir, enc), 'utf8'), expected);
        }
        const out = new Output(path.join(dir, 'l1'), 'latin1');
        await out.write('äö€');
        await out.close();
        assert.deepStrictEqual([...fs.readFileSync(path.join(dir, 'l1'))], [0xe4, 0xf6, 0x3f]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('CSV parser: quotes, line breaks in fields, CRLF across chunks', () => {
    const text = 'a;b\r\n"x;""y""";2\n"multi\nline";3\n4;';
    const p = new CsvParser(';');
    const got = [];
    for (const ch of text) {
        got.push(...p.push(ch));
    }
    got.push(...p.end());
    assert.deepStrictEqual(got.map(r => [r.line, r.fields]), [[1, ['a', 'b']], [2, ['x;"y"', '2']],
        [3, ['multi\nline', '3']], [5, ['4', '']]]);
    assert.strictEqual(guessSeparator('a;b;c\n1;2;3\n'), ';');
    assert.strictEqual(guessSeparator('a\tb\n1\t2\n'), '\t');
    const pv = previewCsv(Buffer.from('\ufeffname,price\nTee,1.50\n'), { encoding: 'utf8' });
    assert.deepStrictEqual([pv.separator, pv.looksLikeHeader, pv.rows], [',', true, [['name', 'price'],
        ['Tee', '1.50']]]);
});

test('a SQL file in pieces: only complete statements run, DELIMITER is carried over', () => {
    const lex = d.lex;
    let r = completeStatements('SELECT 1;\nSELECT 2', lex, false);
    assert.deepStrictEqual(r.statements.map(s => s.text), ['SELECT 1']);
    assert.strictEqual('SELECT 1;\nSELECT 2'.slice(r.rest), '\nSELECT 2');
    r = completeStatements('DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nSELECT', lex, false);
    assert.deepStrictEqual([r.statements.length, r.delimiter], [1, '$$']);
    r = completeStatements('SELECT 1;  ', lex, false);
    assert.deepStrictEqual(r.statements.map(s => s.text), ['SELECT 1']);
    r = completeStatements('SELECT 2', lex, true);
    assert.deepStrictEqual(r.statements.map(s => s.text), ['SELECT 2']);
});

test('IntelliJ data sources: JDBC URL, user from the local file, SSL mode', () => {
    const xml = `<project><component name="DataSourceManagerImpl">
      <data-source source="LOCAL" name="dev &amp; test" uuid="u1">
        <driver-ref>mysql.8</driver-ref>
        <jdbc-url>jdbc:mysql://db.example.com:3307/app?sslMode=VERIFY_IDENTITY&amp;x=1</jdbc-url>
      </data-source>
      <data-source source="LOCAL" name="maria" uuid="u2"><jdbc-url>jdbc:mariadb://localhost/m</jdbc-url></data-source>
      <data-source source="LOCAL" name="pg" uuid="u3"><jdbc-url>jdbc:postgresql://h/db</jdbc-url></data-source>
    </component></project>`;
    const local = `<project><component name="dataSourceStorageLocal">
      <data-source name="dev &amp; test" uuid="u1"><user-name>app_user</user-name>
        <schema-mapping><introspection-scope><node kind="schema" qname="app" /><node kind="schema" qname="log" />
        </introspection-scope></schema-mapping></data-source></component></project>`;
    const found = parseIntellijDataSources(xml, local);
    assert.deepStrictEqual(found.map(f => [f.name, f.host, f.port, f.database, f.user, f.ssl.mode, f.schemaFilter]), [
        ['dev & test', 'db.example.com', 3307, 'app', 'app_user', 'verify-full', 'app, log'],
        ['maria', 'localhost', 3306, 'm', '', 'preferred', ''],
    ]);
});

test('SSH settings: auth kind from older definitions', () => {
    assert.strictEqual(normalize({ ssh: { keyFile: '/k' } }).ssh.auth, 'key');
    assert.strictEqual(normalize({ ssh: {} }).ssh.auth, 'password');
    assert.strictEqual(normalize({ ssh: { auth: 'agent' } }).ssh.auth, 'agent');
});

test('mysqldump gets the password only through its defaults file', () => {
    const args = d.dumpToolArgs({ host: 'h', port: 3306, user: 'u', schema: 's', tables: ['t'],
        ssl: { mode: 'verify-full', ca: '/ca.pem' }, mariadbServer: true }, '/tmp/x.cnf');
    assert.strictEqual(args[0], '--defaults-extra-file=/tmp/x.cnf');
    assert.ok(args.includes('--ssl-mode=VERIFY_IDENTITY') && args.includes('--column-statistics=0'));
    assert.ok(args.includes('--ssl-ca=/ca.pem'));
    assert.deepStrictEqual(args.slice(-2), ['s', 't']);
    const maria = d.dumpToolArgs({ host: 'h', port: 1, user: 'u', schema: 's', ssl: { mode: 'verify-ca' },
        mariadbClient: true }, '/x');
    assert.ok(maria.includes('--ssl') && maria.includes('--ssl-verify-server-cert'));
    assert.ok(!args.some(a => /password/i.test(a) && !a.startsWith('--defaults-extra-file')));
    assert.strictEqual(d.dumpToolDefaults('a"b\\c'), '[client]\npassword="a\\"b\\\\c"\n');
    assert.strictEqual(d.insertRowsSql('s', 't', ['a', 'b'], 2),
        `INSERT INTO ${B}s${B}.${B}t${B} (${B}a${B}, ${B}b${B}) VALUES (?, ?), (?, ?)`);
});
