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
      <data-source source="LOCAL" name="pg" uuid="u3"><jdbc-url>jdbc:postgresql://h/db?sslmode=require</jdbc-url>
      </data-source>
    </component></project>`;
    const local = `<project><component name="dataSourceStorageLocal">
      <data-source name="dev &amp; test" uuid="u1"><user-name>app_user</user-name>
        <schema-mapping><introspection-scope><node kind="schema" qname="app" /><node kind="schema" qname="log" />
        </introspection-scope></schema-mapping></data-source></component></project>`;
    const found = parseIntellijDataSources(xml, local);
    assert.deepStrictEqual(found.map(f => [f.name, f.host, f.port, f.database, f.user, f.ssl.mode, f.schemaFilter]), [
        ['dev & test', 'db.example.com', 3307, 'app', 'app_user', 'verify-full', 'app, log'],
        ['maria', 'localhost', 3306, 'm', '', 'preferred', ''],
        ['pg', 'h', 5432, 'db', '', 'required', ''],
    ]);
    assert.deepStrictEqual(found.map(f => f.dialect), ['mysql', 'mysql', 'postgres']);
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

// ---------------------------------------------------------------- PostgreSQL dump pieces and the dump tool runner

const pgd = require('../src/dialect/pg');
const { dumpSchema, findDumpTool, runDumpTool } = require('../src/export/dump');

test('PostgreSQL DDL loses its schema name, but not inside bodies, strings or other names', () => {
    const ddl = 'CREATE TRIGGER t BEFORE INSERT ON app.orders FOR EACH ROW EXECUTE FUNCTION app.touch();\n' +
        'CREATE TABLE "app"."x" (id integer DEFAULT nextval(\'app.x_id_seq\'::regclass), ' +
        'n bigint DEFAULT nextval(\'"app"."My Seq"\'::regclass), s text DEFAULT \'app.keep\', ' +
        'o other.app_x, q integer REFERENCES apps.y);\n' +
        "CREATE FUNCTION app.f() RETURNS int LANGUAGE sql AS $$SELECT 1 FROM app.t$$;\n" +
        'SELECT x.app.col FROM other.app;';
    assert.strictEqual(pgd.unqualifyDdl(ddl, 'app'),
        'CREATE TRIGGER t BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION touch();\n' +
        'CREATE TABLE "x" (id integer DEFAULT nextval(\'x_id_seq\'::regclass), ' +
        'n bigint DEFAULT nextval(\'"My Seq"\'::regclass), s text DEFAULT \'app.keep\', ' +
        'o other.app_x, q integer REFERENCES apps.y);\n' +
        "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$SELECT 1 FROM app.t$$;\n" +
        'SELECT x.app.col FROM other.app;');
    // a mixed-case schema is always quoted by the server; the bare word folds to another name
    assert.strictEqual(pgd.unqualifyDdl('SELECT * FROM "My".t, my.u, \'"My".s\'::regclass', 'My'),
        'SELECT * FROM t, my.u, \'s\'::regclass');
});

test('PostgreSQL dump statements', () => {
    assert.strictEqual(pgd.dropTableIfExists('v', 'view', true), 'DROP MATERIALIZED VIEW IF EXISTS "v" CASCADE;');
    assert.strictEqual(pgd.dropTableIfExists('s', 'sequence'), 'DROP SEQUENCE IF EXISTS "s" CASCADE;');
    assert.strictEqual(pgd.setSequenceValue({ name: 'x', table: 'Big T', column: 'Id', value: '42' }),
        'SELECT setval(pg_get_serial_sequence(\'"Big T"\', \'Id\'), 42, true);');
    assert.strictEqual(pgd.setSequenceValue({ name: "it's", table: null, value: '7' }),
        'SELECT setval(\'"it\'\'s"\', 7, true);');
    assert.strictEqual(pgd.sequenceOwnedBy({ name: 's', table: 't', column: 'c' }),
        'ALTER SEQUENCE "s" OWNED BY "t"."c";');
    assert.strictEqual(pgd.delimited('CREATE FUNCTION f() … $$;'), 'CREATE FUNCTION f() … $$;');
    assert.match(pgd.dumpHeader('s', 'PostgreSQL 17'), /SET check_function_bodies = false;/);
});

test('pg_dump: password only in the passfile, SSL through the environment, exact schema and table patterns', () => {
    const s = pgd.dumpToolSetup({ host: 'h', port: 5433, user: 'u', database: 'a=b', schema: 'My S',
        tables: ['T"1'], ssl: { mode: 'verify-full', ca: '/ca.pem' }, toolVersion: '16.4', batchSize: 50 },
    'p:w\\x', '/tmp/pass');
    assert.deepStrictEqual(s.args.slice(0, 8), ['--host', 'h', '--port', '5433', '--username', 'u', '--dbname',
        "dbname='a=b'"]);
    assert.ok(s.args.includes('--no-owner') && s.args.includes('--no-privileges') && s.args.includes('--no-password'));
    assert.ok(s.args.includes('--rows-per-insert=50') && s.args.includes('--column-inserts'));
    assert.strictEqual(s.args[s.args.length - 1], '--table="My S"."T""1"');
    assert.ok(!s.args.some(a => a.includes('p:w')));
    assert.deepStrictEqual(s.env, { PGPASSFILE: '/tmp/pass', PGPASSWORD: null, PGSERVICE: null,
        PGSSLMODE: 'verify-full', PGSSLROOTCERT: '/ca.pem', PGSSLCERT: null, PGSSLKEY: null });
    assert.strictEqual(s.secret, '*:*:*:*:p\\:w\\\\x\n');
    const old = pgd.dumpToolSetup({ host: 'h', user: 'u', schema: 's', toolVersion: '11.2' }, '', '/p');
    assert.ok(!old.args.some(a => a.startsWith('--rows-per-insert')) && old.args.includes('--schema="s"')
        && old.args.includes('postgres'));
    assert.strictEqual(old.env.PGSSLMODE, 'prefer');
    assert.ok(s.dropLines.test('\\restrict AbC123') && !s.dropLines.test("\\restrict' x"));
    assert.deepStrictEqual(pgd.dumpToolCommands, ['pg_dump']);
});

test('pg_dump older than the server is refused before it runs', () => {
    assert.match(pgd.dumpToolProblem('16.4', 'PostgreSQL 17.2'), /pg_dump 16\.4 cannot dump PostgreSQL 17/);
    assert.strictEqual(pgd.dumpToolProblem('17.0', 'PostgreSQL 17.2'), null);
    assert.strictEqual(pgd.dumpToolProblem('17.0', 'PostgreSQL 13.16'), null);
    assert.strictEqual(pgd.dumpToolProblem('', 'PostgreSQL 13.16'), null);
});

test('the dump tool runs with a private secret file, without inherited passwords, filtered', {
    skip: process.platform === 'win32' && 'needs sh',
}, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-tool-'));
    try {
        // prints its arguments, the secret file and the environment it got
        const tool = path.join(dir, 'pg_dump');
        fs.writeFileSync(tool, '#!/bin/sh\n' +
            'if [ "$1" = --version ]; then echo "pg_dump (PostgreSQL) 15.3"; exit 0; fi\n' +
            "printf '%s\\n' '\\restrict k3y'\necho \"args $*\"\necho \"pass $(cat \"$PGPASSFILE\")\"\n" +
            'echo "mode $(stat -c %a "$PGPASSFILE")"\necho "env ${PGPASSWORD:-none} $PGSSLMODE"\n' +
            "printf '%s' '\\unrestrict k3y'\n", { mode: 0o755 });
        const saved = { PATH: process.env.PATH, PGPASSWORD: process.env.PGPASSWORD };
        process.env.PATH = dir + path.delimiter + process.env.PATH;
        process.env.PGPASSWORD = 'inherited';
        const temps = () => fs.readdirSync(os.tmpdir())
            .filter(f => f.startsWith('db4code-') && f !== path.basename(dir));
        const tempsBefore = temps();
        let found;
        const file = path.join(dir, 'out.sql');
        try {
            found = findDumpTool(pgd);
            await runDumpTool({ tool: found, dialect: pgd, password: 's3cret', file, conn: { host: 'h', port: 1,
                user: 'u', database: 'db', schema: 's', ssl: { mode: 'required' } } });
        } finally {
            process.env.PATH = saved.PATH;
            if (saved.PGPASSWORD === undefined) {
                delete process.env.PGPASSWORD;
            } else {
                process.env.PGPASSWORD = saved.PGPASSWORD;
            }
        }
        assert.deepStrictEqual(found, { command: 'pg_dump', mariadb: false, version: '15.3' });
        const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
        assert.strictEqual(lines.length, 4, lines.join('\n'));
        assert.match(lines[0], /^args .*--rows-per-insert=100 .*--schema="s"$/);
        assert.ok(!lines[0].includes('s3cret'));
        assert.deepStrictEqual(lines.slice(1), ['pass *:*:*:*:s3cret', 'mode 600', 'env none require']);
        // the secret file's folder is gone afterwards
        assert.deepStrictEqual(temps().filter(f => !tempsBefore.includes(f)), []);

        // MySQL's dialect gives arguments and a defaults file; a failing tool reports stderr, not the password
        const my = path.join(dir, 'mysqldump');
        fs.writeFileSync(my, '#!/bin/sh\necho "$1" >&2\ncat "${1#--defaults-extra-file=}" >&2\nexit 2\n',
            { mode: 0o755 });
        await assert.rejects(runDumpTool({ tool: { command: my, mariadb: false }, dialect: d, password: 'pw',
            file, conn: { host: 'h', port: 1, user: 'u', schema: 's' } }), err => {
            assert.match(err.message, /failed \(exit 2\): --defaults-extra-file=.*\.cnf \[client\]/);
            return true;
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const at0 = (text, s) => {
    const i = text.indexOf(s);
    assert.ok(i >= 0, s);
    return i;
};

test('built-in dump: dialect flags decide terminators, order and where foreign keys go', async () => {
    const calls = [];
    const fake = base => ({
        ...base,
        listTables: async () => [{ name: 't1', kind: 'table' }, { name: 't2', kind: 'table' },
            { name: 'v', kind: 'view' }],
        listRoutines: async () => [{ name: 'f', kind: 'function', args: base === pgd ? 'integer' : undefined }],
        listTriggers: async () => [{ name: 'tr', table: 't1' }, { name: 'tr2', table: 't2' }],
        listEvents: async () => [],
        showCreate: async (db, kind, schema, name, extra) => {
            calls.push([kind, name, extra && extra.table]);
            return base.qualify(schema, name).replace(/^/, `CREATE ${kind} `) + (base === pgd ? ';' : '');
        },
        tableDdl: async (db, schema, name, o) => `CREATE table ${base.qualify(schema, name)} fk=${o.foreignKeys};`,
        foreignKeysDdl: base === pgd ? async (db, schema, name) => (name === 't1'
            ? `ALTER TABLE ${base.qualify(schema, name)} ADD FOREIGN KEY;` : '') : undefined,
        dumpSequences: base === pgd ? async () => [] : undefined,
        dumpTypes: base === pgd ? async () => [{ name: 'mood', ddl: "CREATE TYPE \"mood\" AS ENUM ('a');" }]
            : undefined,
        dumpTablePlan: base === pgd ? async () => ({ columns: null, before: '', after: '' }) : undefined,
        sortViews: base === pgd ? async (db, s, views) => views : undefined,
        dumpTriggerRoutines: base === pgd ? async () => [{ name: 'f', kind: 'function', args: 'integer' }]
            : undefined,
    });
    const run = async (dialect, tables) => {
        let text = '';
        const session = { dialect, serverVersion: 'x', metaDb: async () => ({}),
            run: async (key, sql, h) => {
                h.onColumns([{ name: 'a', numeric: true }]);
                await h.onRows([['1']]);
            } };
        await dumpSchema({ session, key: 'k', schema: 's', tables, out: { write: async x => {
            text += x;
        } }, options: { data: true, drop: false, programs: true, batchSize: 10 } });
        return text;
    };
    const my = await run(fake(d), ['t1', 'v']);
    // one trigger of the chosen table, once; MySQL statements get their ';'
    assert.strictEqual(my.split('-- Trigger').length, 2);
    assert.ok(my.includes(`CREATE table ${B}t1${B};\n`));
    assert.ok(my.includes(`DELIMITER ;;\nCREATE trigger ${B}tr${B} ;;\nDELIMITER ;`));
    assert.ok(!my.includes('-- Function'));
    const pg = await run(fake(pgd), null);
    assert.ok(!pg.includes(';;'));
    assert.ok(pg.includes('-- Type mood\n\nCREATE TYPE "mood" AS ENUM (\'a\');\n'));
    assert.ok(at0(pg, '-- Type mood') < at0(pg, '-- Table t1'));
    assert.match(pg, /CREATE table "t1" fk=false;\n/);
    const at = s => pg.indexOf(s);
    assert.ok(at('INSERT INTO "t2"') < at('-- Foreign keys of t1') && at('-- Foreign keys of t1') < at('-- Function'));
    assert.ok(at('-- Function f(integer)') < at('-- View v') && at('-- View v') < at('-- Trigger tr'));
    assert.ok(!pg.includes('-- Foreign keys of t2'));
    assert.deepStrictEqual(calls.filter(c => c[0] === 'trigger').slice(-2), [['trigger', 'tr', 't1'],
        ['trigger', 'tr2', 't2']]);
    const part = await run(fake(pgd), ['t1']);
    assert.match(part, /-- Function f\(integer\)[\s\S]*-- Trigger tr\n/);
    assert.ok(!part.includes('tr2'));
});
