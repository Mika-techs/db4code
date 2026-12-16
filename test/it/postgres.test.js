'use strict';
// Integration tests against real PostgreSQL 13 and 17 containers: driver, metadata, statements, editing,
// transactions, cancel, the database level, SSH, export, CSV import and Run SQL File.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const ssh2 = require('ssh2');
const dialect = require('../../src/dialect/pg');
const { Session, testConnection } = require('../../src/session');
const { MetadataCache } = require('../../src/metadata');
const { split } = require('../../src/splitter');
const { tokenize } = require('../../src/tokenizer');
const { normalize } = require('../../src/connections');
const { runStatements, fetchPage } = require('../../src/runner');
const { rowIdentity, planChanges, submitPlan } = require('../../src/editing');
const { sourceTable, resultEditInfo } = require('../../src/result-edits');
const { referencingTargets, matchValues } = require('../../src/navigation');
const { Output } = require('../../src/export/output');
const { exportQuery } = require('../../src/export/run');
const { runSqlFile } = require('../../src/sqlfile');
const { importCsv } = require('../../src/csv');
const { dockerAvailable, startPostgres, PG_SERVERS, PASSWORD } = require('./docker');

const hasDocker = dockerAvailable();

/** A tiny SSH server: password "ssh-pw" for user "tunnel", forwards TCP channels. */
async function sshServer() {
    const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
    const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
        client.on('authentication', ctx => {
            if (ctx.method === 'password' && ctx.username === 'tunnel' && ctx.password === 'ssh-pw') {
                ctx.accept();
            } else {
                ctx.reject(['password']);
            }
        });
        client.on('ready', () => {
            client.on('tcpip', (accept, reject, info) => {
                const sock = net.connect(info.destPort, info.destIP, () => {
                    const ch = accept();
                    ch.pipe(sock).pipe(ch);
                });
                sock.on('error', () => reject());
            });
        });
        client.on('error', () => {});
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return { port: server.address().port, close: () => server.close() };
}

const FIXTURE = `
CREATE SCHEMA fx;
SET search_path TO fx;
CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy');
CREATE TABLE types (
    id integer PRIMARY KEY,
    big bigint,
    num numeric(40,10),
    dbl double precision,
    flag boolean,
    ts timestamp,
    tstz timestamptz,
    d date,
    txt varchar(50),
    js jsonb,
    bytes bytea,
    m mood,
    arr integer[],
    u uuid
);
INSERT INTO types VALUES
    (1, 9223372036854775807, 123456789012345678901234567890.1234567890, 0.1, true, '2024-02-29 23:59:59.123456',
     '2024-01-02 03:04:05+02', 'infinity', 'NULL', '{"a": [1, 2.50]}', '\\x89504e470d0a', 'happy', '{1,2,3}',
     'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'),
    (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, E'\\u263a it''s', NULL, NULL, NULL, NULL, NULL);
CREATE TABLE parent (a integer, b integer, PRIMARY KEY (a, b));
CREATE TABLE child (id serial PRIMARY KEY, pa integer, pb integer, note text,
    CONSTRAINT fk_parent FOREIGN KEY (pa, pb) REFERENCES parent (a, b) ON DELETE CASCADE);
CREATE INDEX ix_p ON child (pa, pb);
CREATE INDEX ix_lower ON child (lower(note));
CREATE VIEW v_child AS SELECT id FROM child;
CREATE MATERIALIZED VIEW mv_child AS SELECT count(*) AS n FROM child;
CREATE SEQUENCE seq_free START 100;
COMMENT ON TABLE parent IS 'the parent';
CREATE FUNCTION add_one(x integer) RETURNS integer LANGUAGE plpgsql AS $$
BEGIN
    -- a semicolon inside the body; does not end the statement
    RETURN x + 1;
END;
$$;
CREATE FUNCTION add_one(x bigint, y bigint) RETURNS bigint LANGUAGE sql AS $f$ SELECT x + y $f$;
CREATE PROCEDURE noop() LANGUAGE sql AS $$ SELECT 1 $$;
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.note := coalesce(NEW.note, 't'); RETURN NEW; END $$;
CREATE TRIGGER trg_touch BEFORE INSERT OR UPDATE ON child FOR EACH ROW EXECUTE FUNCTION touch();
`;

for (const server of PG_SERVERS) {
    test(server.name, { skip: !hasDocker && 'Docker not available', timeout: 300000 }, async t => {
        const db = await startPostgres(server);
        t.after(() => db.stop());
        const def = normalize({
            dialect: 'postgres', name: server.name, host: '127.0.0.1', port: db.port, user: 'postgres',
            ssl: { mode: 'preferred' },
        });
        const session = new Session(def, dialect, { secret: async () => PASSWORD });
        t.after(() => session.disconnect());
        const rows = async (sql, key = 'read', schema) => {
            const out = [];
            await session.run(key, sql, { schema, onColumns() {}, onRows: r => out.push(...r), onOk() {} });
            return out;
        };
        const exec = (sql, key = 'setup') => session.change(key, sql);

        await t.test('test connection reports version; wrong password is reported without it', async () => {
            const info = await testConnection(def, PASSWORD, dialect);
            assert.match(info.version, new RegExp(`^PostgreSQL ${server.name.split(':')[1]}\\.`));
            assert.strictEqual(session.database, 'postgres');
            await assert.rejects(testConnection(def, 'wrong-pw-123', dialect), err => {
                const d = dialect.describeError(err);
                assert.strictEqual(d.authFailed, true);
                assert.ok(!d.message.includes('wrong-pw-123'));
                return true;
            });
        });

        await t.test('fixture script with dollar-quoted bodies runs statement by statement', async () => {
            const events = [];
            const res = await runStatements({
                session, key: 'fixture', statements: split(FIXTURE, dialect.lex),
                settings: { resultLimit: 0, confirmDmlWithoutWhere: true },
                confirm: async () => true, emit: e => events.push(e),
            });
            assert.deepStrictEqual(events.filter(e => e.level === 'error'), []);
            assert.strictEqual(res.failed, false);
        });

        await t.test('values come back exactly, columns name their table', async () => {
            const got = [];
            let cols;
            await session.run('k', 'SELECT * FROM fx.types ORDER BY id', {
                onColumns: c => { cols = c; }, onRows: r => got.push(...r),
            });
            const [r1, r2] = got;
            const v = (r, n) => r[cols.findIndex(c => c.name === n)];
            assert.strictEqual(v(r1, 'big'), '9223372036854775807');
            assert.strictEqual(v(r1, 'num'), '123456789012345678901234567890.1234567890');
            assert.strictEqual(v(r1, 'dbl'), '0.1');
            assert.strictEqual(v(r1, 'flag'), 'true');
            assert.strictEqual(v(r1, 'ts'), '2024-02-29 23:59:59.123456');
            assert.strictEqual(v(r1, 'd'), 'infinity');
            assert.strictEqual(v(r1, 'txt'), 'NULL');
            assert.strictEqual(v(r1, 'js'), '{"a": [1, 2.50]}');
            assert.deepStrictEqual(v(r1, 'bytes'), Buffer.from('89504e470d0a', 'hex'));
            assert.strictEqual(v(r1, 'm'), 'happy');
            assert.strictEqual(v(r1, 'arr'), '{1,2,3}');
            assert.strictEqual(v(r2, 'txt'), "☺ it's");
            assert.strictEqual(v(r2, 'big'), null);
            const col = n => cols.find(c => c.name === n);
            assert.deepStrictEqual([col('big').numeric, col('num').numeric, col('txt').numeric], [true, true, false]);
            assert.strictEqual(col('bytes').binary, true);
            assert.deepStrictEqual([col('id').schema, col('id').table, col('id').column], ['fx', 'types', 'id']);
            assert.strictEqual(col('m').type, 'mood');
        });

        await t.test('metadata: databases, schemas, objects', async () => {
            const meta = new MetadataCache(dialect, () => session.metaDb());
            assert.ok((await meta.databases()).some(d => d.name === 'postgres'));
            const schemas = (await meta.schemas()).map(s => s.name);
            assert.deepStrictEqual(schemas.slice(-2), ['information_schema', 'pg_catalog']);
            assert.ok(schemas.includes('fx') && schemas.includes('public'));
            const tables = await meta.level('fx', 'tables');
            assert.deepStrictEqual(tables.map(x => `${x.name}:${x.kind}${x.materialized ? ':m' : ''}`),
                ['child:table', 'mv_child:view:m', 'parent:table', 'types:table', 'v_child:view']);
            assert.strictEqual(tables.find(x => x.name === 'parent').comment, 'the parent');
            const cols = await meta.forTable('fx', 'child', 'columns');
            assert.deepStrictEqual(cols.map(c => [c.name, c.type, c.key, c.autoIncrement]), [
                ['id', 'integer', 'primary', true], ['pa', 'integer', 'index', false],
                ['pb', 'integer', '', false], ['note', 'text', '', false]]);
            const typeCols = await meta.forTable('fx', 'types', 'columns');
            assert.deepStrictEqual(typeCols.find(c => c.name === 'm').enumValues, ['sad', 'ok', 'happy']);
            const idx = await meta.forTable('fx', 'child', 'indexes');
            assert.deepStrictEqual(idx.map(i => [i.name, i.columns, i.primary]), [
                ['child_pkey', ['id'], true], ['ix_lower', ['(lower(note))'], false], ['ix_p', ['pa', 'pb'], false]]);
            const fks = await meta.forTable('fx', 'child', 'foreignKeys');
            assert.deepStrictEqual(fks, [{ table: 'child', name: 'fk_parent', columns: ['pa', 'pb'], refSchema: 'fx',
                refTable: 'parent', refColumns: ['a', 'b'], onUpdate: 'NO ACTION', onDelete: 'CASCADE' }]);
            const routines = await meta.level('fx', 'routines');
            assert.deepStrictEqual(routines.map(r => `${r.name}(${r.args}):${r.kind}`), [
                'add_one(x bigint, y bigint):function', 'add_one(x integer):function', 'noop():procedure',
                'touch():function']);
            const triggers = await meta.level('fx', 'triggers');
            assert.deepStrictEqual(triggers, [{ name: 'trg_touch', table: 'child', timing: 'BEFORE',
                event: 'INSERT OR UPDATE' }]);
            const seqs = await meta.level('fx', 'sequences');
            assert.deepStrictEqual(seqs.map(s => [s.name, s.owner]), [['child_id_seq', 'child.id'],
                ['seq_free', null]]);
            assert.deepStrictEqual(await meta.level('fx', 'events'), []);
        });

        await t.test('DDL of views, routines, triggers and sequences', async () => {
            const mdb = await session.metaDb();
            assert.match(await dialect.showCreate(mdb, 'view', 'fx', 'v_child'),
                /^CREATE OR REPLACE VIEW "fx"\."v_child" AS\n SELECT (child\.)?id\s+FROM fx\.child;$/);
            assert.match(await dialect.showCreate(mdb, 'view', 'fx', 'mv_child'), /^CREATE MATERIALIZED VIEW/);
            const fn = await dialect.showCreate(mdb, 'function', 'fx', 'add_one(x integer)');
            assert.match(fn, /CREATE OR REPLACE FUNCTION fx\.add_one\(x integer\)/);
            assert.match(fn, /RETURN x \+ 1;/);
            assert.match(await dialect.showCreate(mdb, 'trigger', 'fx', 'trg_touch', { table: 'child' }),
                /^CREATE TRIGGER trg_touch BEFORE INSERT OR UPDATE ON fx\.child/);
            assert.match(await dialect.showCreate(mdb, 'sequence', 'fx', 'seq_free'), /START WITH 100/);
            await assert.rejects(dialect.showCreate(mdb, 'view', 'fx', 'nope'), /not found/);
        });

        await t.test('errors name the line of the statement', async () => {
            const events = [];
            await runStatements({ session, key: 'err', statements: split('SELECT 1;\nSELECT\n  nope\nFROM fx.types;',
                dialect.lex), settings: { resultLimit: 0 }, confirm: async () => true, emit: e => events.push(e) });
            const err = events.find(e => e.level === 'error');
            assert.match(err.text, /^\[42703\] column "nope" does not exist/);
            assert.strictEqual(err.line, 2);
        });

        await t.test('pg_sleep is cancelled within a second', async () => {
            const running = session.run('sleep', 'SELECT pg_sleep(60)', { onColumns() {}, onRows() {} });
            await new Promise(r => setTimeout(r, 300));
            const started = Date.now();
            assert.strictEqual(await session.cancel('sleep'), true);
            await assert.rejects(running, err => dialect.describeError(err).cancelled === true);
            assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
            assert.deepStrictEqual(await rows('SELECT 1', 'sleep'), [['1']], 'the console still works');
        });

        await t.test('read-only connections refuse writes on the server too', async () => {
            const ro = new Session({ ...def, readOnly: true }, dialect, { secret: async () => PASSWORD });
            try {
                await assert.rejects(ro.run('k', 'INSERT INTO fx.parent VALUES (1, 1)',
                    { onColumns() {}, onRows() {} }),
                    err => /read-only transaction/.test(dialect.describeError(err).message));
                assert.strictEqual(dialect.isReadOnlyStatement(tokenize('SET SESSION CHARACTERISTICS AS ' +
                    'TRANSACTION READ WRITE', dialect.lex)), false);
            } finally {
                await ro.disconnect();
            }
        });

        await t.test('console schema follows the binding and SET search_path', async () => {
            assert.deepStrictEqual(await rows('SELECT current_schema()', 'schema', 'fx'), [['fx']]);
            // extensions in public stay reachable
            assert.deepStrictEqual(await rows('SHOW search_path', 'schema', 'fx'), [['fx, public']]);
            assert.deepStrictEqual(await rows('SELECT count(*) FROM parent', 'schema', 'fx'), [['0']]);
            const tokens = tokenize('SET search_path TO "Other", public', dialect.lex);
            assert.strictEqual(dialect.parseUse(tokens), 'Other');
        });

        await t.test('manual transactions: BEGIN before the first statement, invisible until commit', async () => {
            const count = async key => (await rows('SELECT count(*) FROM fx.parent WHERE a >= 100', key))[0][0];
            const run = sql => runStatements({ session, key: 'tx', statements: split(sql, dialect.lex),
                settings: { resultLimit: 0, confirmDmlWithoutWhere: false }, confirm: async () => true,
                emit() {} });
            await session.setManual('tx', true);
            await run('INSERT INTO fx.parent VALUES (100, 1); INSERT INTO fx.parent VALUES (101, 1)');
            assert.deepStrictEqual(session.txState('tx'), { manual: true, pending: 2, open: true });
            assert.strictEqual(await count('other'), '0');
            await session.rollback('tx');
            assert.strictEqual(await count('tx'), '0');
            await run('INSERT INTO fx.parent VALUES (102, 1)');
            await session.commit('tx');
            assert.strictEqual(await count('other'), '1');
            // a read opens a transaction too; switching to auto ends it
            await run('SELECT 1');
            assert.strictEqual(session.consoles.get('tx').conn.inTransaction, true);
            await session.setManual('tx', false);
            assert.strictEqual(session.consoles.get('tx').conn.inTransaction, false);
            await run('DELETE FROM fx.parent WHERE a >= 100');
            assert.strictEqual(await count('other'), '0');
            // DDL is transactional: no implicit commit
            await run('BEGIN; CREATE TABLE fx.gone (x int); ROLLBACK');
            assert.deepStrictEqual(await rows("SELECT to_regclass('fx.gone')::text"), [[null]]);
        });

        await t.test('table editor changes run with $n parameters in one transaction', async () => {
            await exec('CREATE TABLE fx.ed (a integer, b varchar(10), v numeric(40,10), by bytea, js jsonb, ' +
                'm fx.mood, flag boolean, g integer GENERATED ALWAYS AS (a * 2) STORED, ' +
                'ts timestamptz DEFAULT now(), PRIMARY KEY (a, b))');
            await exec("INSERT INTO fx.ed (a, b, v) VALUES (1, 'x', 1.5), (2, 'y', 2.5), (3, 'z', 3.5)");
            await exec('CREATE TABLE fx.nokey (x integer)');
            await exec('CREATE TABLE fx.pk_partial (id integer NOT NULL, u integer NOT NULL)');
            await exec('CREATE UNIQUE INDEX uq_partial ON fx.pk_partial (id) WHERE u > 0');
            const meta = new MetadataCache(dialect, () => session.metaDb());
            const identity = async table => rowIdentity(await meta.forTable('fx', table, 'columns'),
                await meta.forTable('fx', table, 'indexes'));
            assert.deepStrictEqual((await identity('ed')).columns, ['a', 'b']);
            assert.strictEqual(await identity('nokey'), null);
            assert.strictEqual(await identity('pk_partial'), null);
            const metaCols = await meta.forTable('fx', 'ed', 'columns');
            const columns = metaCols.map(c => ({ ...c, editKind: dialect.editKind(c) }));
            assert.deepStrictEqual(columns.map(c => c.editKind),
                ['text', 'text', 'text', 'bytes', 'json', 'enum', 'enum', 'none', 'text']);
            const plan = changes => planChanges({ dialect, schema: 'fx', table: 'ed', columns, key: ['a', 'b'],
                changes, resolveBytes: cell => Buffer.from(cell.hex, 'hex') });
            const read = () => rows('SELECT a, b, v, by, js, m, flag, g FROM fx.ed ORDER BY a');
            const logged = [];
            const submit = changes => {
                const p = plan(changes);
                assert.deepStrictEqual(p.errors, []);
                return submitPlan({ session, key: 'editor', statements: p.statements,
                    logSql: sql => logged.push(sql) });
            };
            const big = '123456789012345678901234567890.1234567890';
            const ok = await submit([
                { kind: 'update', rowId: 1, row: 1, key: { a: '1', b: 'x' },
                    values: { v: big, by: { bin: true, size: 3, hex: '00ff10' }, js: '{"k": 12345678901234567890}',
                        m: 'ok', flag: 'true' } },
                { kind: 'update', rowId: 3, row: 3, key: { a: '3', b: 'z' }, values: { v: '3.5' } },
                { kind: 'delete', rowId: 2, row: 2, key: { a: '2', b: 'y' } },
                { kind: 'insert', rowId: 4, row: 4, values: { a: '2', b: 'y', v: { def: true }, js: null } },
            ]);
            assert.deepStrictEqual(ok, { ok: true, count: 4 });
            let got = await read();
            assert.deepStrictEqual(got.map(r => r.slice(0, 3)), [['1', 'x', big], ['2', 'y', null],
                ['3', 'z', '3.5000000000']]);
            assert.deepStrictEqual(got[0][3], Buffer.from([0x00, 0xff, 0x10]));
            assert.match(got[0][4], /12345678901234567890/);
            assert.deepStrictEqual(got[0].slice(5), ['ok', 'true', '2']);
            assert.ok(logged.length && logged.every(l => !l.includes(big)), 'values stay out of the log');
            assert.ok(logged.some(l => /\$1/.test(l)));

            const conflict = await submit([
                { kind: 'update', rowId: 1, row: 1, key: { a: '1', b: 'x' }, values: { v: '7' } },
                { kind: 'update', rowId: 5, row: 2, key: { a: '9', b: 'q' }, values: { v: '8' } },
            ]);
            assert.strictEqual(conflict.ok, false);
            assert.match(conflict.message, /^Row 2 \(a = 9, b = q\) was not found/);
            got = await read();
            assert.strictEqual(got[0][2], big);
            const dup = await submit([
                { kind: 'delete', rowId: 3, row: 3, key: { a: '3', b: 'z' } },
                { kind: 'insert', rowId: 6, row: 4, values: { a: '1', b: 'x' } },
            ]);
            assert.strictEqual(dup.ok, false);
            assert.match(dup.message, /^New row 4: \[23505\] duplicate key/);
            assert.strictEqual((await read()).length, 3);
            const bad = plan([{ kind: 'update', rowId: 1, row: 1, key: { a: '1', b: 'x' },
                values: { m: 'angry', a: '99999999999' } }]);
            assert.strictEqual(bad.errors.length, 2);
        });

        await t.test('another database gets its own session, sharing the password', async () => {
            await exec('CREATE DATABASE other');
            let asked = 0;
            const main = new Session(def, dialect, { secret: async () => undefined,
                askPassword: async () => { asked++; return PASSWORD; } });
            const other = new Session(def, dialect, { database: 'other', parent: main, secret: async () => undefined });
            try {
                assert.deepStrictEqual(await (async () => {
                    const out = [];
                    await other.run('k', 'SELECT current_database()', { onColumns() {}, onRows: r => out.push(...r) });
                    return out;
                })(), [['other']]);
                await main.connect();
                assert.strictEqual(asked, 1);
                const meta = new MetadataCache(dialect, () => other.metaDb());
                assert.ok(!(await meta.schemas()).some(s => s.name === 'fx'));
            } finally {
                await other.disconnect();
                await main.disconnect();
            }
        });

        await t.test('SSH tunnel: login, host key check, TLS through the channel', async () => {
            const sshd = await sshServer();
            t.after(() => sshd.close());
            const tunneled = normalize({ ...def, name: 'via ssh', ssh: { enabled: true, host: '127.0.0.1',
                port: sshd.port, user: 'tunnel', auth: 'password' } });
            const s = new Session(tunneled, dialect, {
                secret: async kind => ({ password: PASSWORD, sshPassword: 'ssh-pw' })[kind],
                verifyHostKey: async () => true,
            });
            try {
                const out = [];
                await s.run('k', 'SELECT 41 + 1', { onColumns() {}, onRows: r => out.push(...r) });
                assert.deepStrictEqual(out, [['42']]);
                const child = new Session(tunneled, dialect, { database: 'other', parent: s,
                    secret: async () => undefined });
                await child.run('k', 'SELECT 1', { onColumns() {}, onRows() {} });
                await child.disconnect();
                assert.ok(s.tunnel.client, 'the child left the shared tunnel open');
            } finally {
                await s.disconnect();
            }
        });

        await t.test('export, run SQL file and CSV import', async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-pg-'));
            t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
            await exec('CREATE SCHEMA ex');
            await exec('CREATE TABLE ex.big (id integer PRIMARY KEY, u bigint, d numeric(20,5), t text, b bytea)');
            await exec("INSERT INTO ex.big SELECT i, 9223372036854775807 - i, i / 7.0, 'it''s ' || i || ' ä€', " +
                "decode(lpad(to_hex(i), 8, '0'), 'hex') FROM generate_series(1, 3000) i");
            const csv = path.join(dir, 'big.csv');
            const out = new Output(csv, 'utf8');
            const write = out.write.bind(out);
            out.write = async text => {
                await new Promise(r => setTimeout(r, 1));
                return write(text);
            };
            const res = await exportQuery({ session, key: 'export', sql: 'SELECT * FROM ex.big ORDER BY id',
                format: 'csv', options: { separator: ';', header: true }, out });
            await out.close();
            assert.strictEqual(res.rows, 3000);
            const lines = fs.readFileSync(csv, 'utf8').trimEnd().split('\r\n');
            assert.strictEqual(lines.length, 3001);
            assert.strictEqual(lines[1], "1;9223372036854775806;0.14286;it's 1 ä€;0x00000001");

            const sqlOut = path.join(dir, 'big-insert.sql');
            const o2 = new Output(sqlOut, 'utf8');
            await exportQuery({ session, key: 'export', sql: 'SELECT * FROM ex.big WHERE id <= 3 ORDER BY id',
                format: 'sql', options: { target: '"ex"."big_copy"', batchSize: 2 }, out: o2 });
            await o2.close();
            await exec('CREATE TABLE ex.big_copy (LIKE ex.big)');
            const file = path.join(dir, 'script.sql');
            fs.writeFileSync(file, fs.readFileSync(sqlOut, 'utf8') +
                '\nCREATE FUNCTION ex.f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END; $$;\n' +
                'SELECT * FROM nowhere;\nSELECT 2;\n');
            const errors = [];
            const ran = await runSqlFile({ session, key: 'file', schema: 'ex', file, chunkSize: 64,
                onError: async e => {
                    errors.push(e.line);
                    return 'continue';
                } });
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(ran.failed, 1);
            assert.deepStrictEqual(await rows('SELECT id, u, b FROM ex.big_copy ORDER BY id'), [
                ['1', '9223372036854775806', Buffer.from('00000001', 'hex')],
                ['2', '9223372036854775805', Buffer.from('00000002', 'hex')],
                ['3', '9223372036854775804', Buffer.from('00000003', 'hex')]]);
            assert.deepStrictEqual(await rows('SELECT ex.f()'), [['1']]);

            await exec('CREATE TABLE ex.imp (id integer PRIMARY KEY, name varchar(20), amount numeric(10,2))');
            const csvIn = path.join(dir, 'in.csv');
            fs.writeFileSync(csvIn, '﻿id;name;amount\n1;"a;b";1.50\n2;;2\nx;bad;3\n\n4;"multi\nline";\n');
            const imp = onError => importCsv({ session, key: 'import', schema: 'ex', table: 'imp', file: csvIn,
                format: { encoding: 'utf8', separator: ';', header: true },
                mapping: [{ column: 'id', index: 0 }, { column: 'name', index: 1 }, { column: 'amount', index: 2 }],
                emptyAsNull: true, batchSize: 2, onError });
            const skipped = await imp('skip');
            assert.deepStrictEqual([skipped.rows, skipped.inserted, skipped.failed, skipped.errors[0].line],
                [4, 3, 1, 4]);
            assert.deepStrictEqual(await rows('SELECT id, name, amount FROM ex.imp ORDER BY id'),
                [['1', 'a;b', '1.50'], ['2', null, '2.00'], ['4', 'multi\nline', null]]);
        });

        await t.test('visual explain, system schemas, editable results, following a key', async () => {
            const events = [];
            const res = await runStatements({
                session, key: 'plan', explain: 'plan',
                statements: split('SELECT * FROM fx.child c JOIN fx.parent p ON p.a = c.pa AND p.b = c.pb ' +
                    'WHERE c.note IS NOT NULL ORDER BY c.id', dialect.lex),
                settings: { resultLimit: 500, confirmDmlWithoutWhere: true }, confirm: async () => true,
                emit: e => events.push(e),
            });
            assert.strictEqual(res.failed, false, JSON.stringify(events.filter(e => e.level === 'error')));
            const plan = events.find(e => e.type === 'plan').plan;
            assert.ok(plan.maxCost > 0);
            const labels = [];
            const walk = n => {
                labels.push(n.label);
                n.children.forEach(walk);
            };
            walk(plan.root);
            assert.ok(labels.some(l => / on child c\b/.test(l)), labels.join(' | '));

            const meta = new MetadataCache(dialect, () => session.metaDb());
            const schemas = await meta.schemas();
            assert.deepStrictEqual(schemas.filter(x => x.system).map(x => x.name), ['information_schema',
                'pg_catalog']);

            let cols;
            await session.run('k', 'SELECT note, id, length(note) AS len FROM fx.child', {
                onColumns: c => { cols = c; }, onRows: () => {}, onOk() {},
            });
            const source = sourceTable(cols);
            assert.deepStrictEqual(source, { schema: 'fx', table: 'child' });
            const info = resultEditInfo({ columns: cols, source, dialect,
                tableColumns: await meta.forTable('fx', 'child', 'columns'),
                indexes: await meta.forTable('fx', 'child', 'indexes') });
            assert.strictEqual(info.editable, true, info.reason);
            assert.deepStrictEqual(info.cols.map(c => c && c.source), ['note', 'id', null]);

            await exec('INSERT INTO fx.parent VALUES (70, 80)');
            await exec('INSERT INTO fx.child (pa, pb, note) VALUES (70, 80, \'nav\')');
            const [target] = referencingTargets(await meta.level('fx', 'foreignKeys'), 'fx', 'parent', 'a');
            assert.strictEqual(target.table, 'child');
            const m = matchValues(target, { a: '70', b: '80' });
            const found = await rows(`SELECT note FROM fx.child WHERE ${dialect.matchCondition(m.pairs)}`);
            assert.deepStrictEqual(found, [['nav']]);
            await exec('DELETE FROM fx.parent WHERE a = 70');
        });

        await t.test('results page, sort by position and filter on the server', async () => {
            const sql = 'SELECT n, n % 3 AS m, n FROM generate_series(1, 5) AS s(n)';
            const page = async o => {
                const events = [];
                const r = await fetchPage({ session, key: 'page', resultId: 'r', sql, settings: { resultLimit: 2 },
                    emit: e => events.push(e), ...o });
                return { r, rows: events.filter(e => e.type === 'rows').flatMap(e => e.rows), events };
            };
            const p2 = await page({ offset: 2, orderBy: [{ index: 0, desc: false }] });
            assert.deepStrictEqual(p2.rows.map(x => x[0]), ['3', '4']);
            assert.deepStrictEqual(p2.r, { ok: true, rows: 4, truncated: true });
            const sorted = await page({ offset: 0, orderBy: [{ index: 1, desc: true }, { index: 0, desc: true }] });
            assert.deepStrictEqual(sorted.rows, [['5', '2', '5'], ['2', '2', '2']]);
            const filtered = await page({ offset: 0, where: 'n = 1' });
            assert.ok(filtered.events.some(e => e.type === 'message' && /unique column names/.test(e.text)),
                'a filter needs unique column names');
            const ok = await page({ offset: 0, sql: 'SELECT n FROM generate_series(1, 6) AS s(n)', where: 'n > 5' });
            assert.deepStrictEqual(ok.rows, [['6']]);
            // a data-modifying CTE is never run again for a page
            assert.strictEqual(dialect.pageQuery('WITH d AS (DELETE FROM ex.imp RETURNING *) SELECT * FROM d',
                { limit: 10 }), null);
        });
    });
}
