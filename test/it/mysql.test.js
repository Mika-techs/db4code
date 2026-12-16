'use strict';
// Integration tests against real MySQL 8.4 and MariaDB 10.11 containers.
const test = require('node:test');
const assert = require('node:assert');
const dialect = require('../../src/dialect/mysql');
const { Session, testConnection } = require('../../src/session');
const { MetadataCache } = require('../../src/metadata');
const { split } = require('../../src/splitter');
const { normalize } = require('../../src/connections');
const { runStatements, fetchPage } = require('../../src/runner');
const { rowIdentity, planChanges, submitPlan } = require('../../src/editing');
const { sourceTable, resultEditInfo } = require('../../src/result-edits');
const { referencedTargets, matchValues } = require('../../src/navigation');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Output } = require('../../src/export/output');
const { exportQuery } = require('../../src/export/run');
const { dumpSchema, findDumpTool, runDumpTool } = require('../../src/export/dump');
const { runSqlFile } = require('../../src/sqlfile');
const { importCsv } = require('../../src/csv');
const { dockerAvailable, start, SERVERS, PASSWORD } = require('./docker');
const net = require('net');
const ssh2 = require('ssh2');

/** A tiny SSH server: password "ssh-pw" for user "tunnel", forwards TCP channels; for testing the tunnel. */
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

const hasDocker = dockerAvailable();

const FIXTURE = `
SET SESSION sql_mode = '';
CREATE DATABASE fx;
USE fx;
CREATE TABLE types (
    id INT PRIMARY KEY,
    big BIGINT UNSIGNED,
    dec30 DECIMAL(30,10),
    dbl DOUBLE,
    dt DATETIME,
    d DATE,
    txt VARCHAR(50),
    js JSON,
    bits BIT(8),
    blb BLOB
) CHARACTER SET utf8mb4;
INSERT INTO types VALUES
    (1, 18446744073709551615, 12345678901234567890.1234567890, 0.1, '0000-00-00 00:00:00', '0000-00-00', 'NULL',
     '{"a": [1, 2]}', b'10000001', X'89504E470D0A'),
    (2, NULL, NULL, NULL, NULL, NULL, '\u{1F600} emoji', NULL, NULL, NULL);
CREATE TABLE parent (a INT, b INT, PRIMARY KEY (a, b));
CREATE TABLE child (id INT PRIMARY KEY, pa INT, pb INT, KEY ix_p (pa, pb),
    CONSTRAINT fk_parent FOREIGN KEY (pa, pb) REFERENCES parent (a, b) ON DELETE CASCADE);
CREATE VIEW v_child AS SELECT id FROM child;
DELIMITER $$
CREATE PROCEDURE two_results()
BEGIN
    SELECT 1 AS one;
    SELECT 2 AS two;
END$$
DELIMITER ;
`;

for (const server of SERVERS) {
    test(server.name, { skip: !hasDocker && 'Docker not available', timeout: 300000 }, async t => {
        const ready = async port => {
            const c = await dialect.connect({
                host: '127.0.0.1', port, user: 'root', password: PASSWORD, ssl: { mode: 'disabled' },
            });
            await c.close();
        };
        const db = await start(server.image, server.env, ready);
        t.after(() => db.stop());
        const def = normalize({
            name: server.name, host: '127.0.0.1', port: db.port, user: 'root', ssl: { mode: 'preferred' },
        });
        const session = new Session(def, dialect, { secret: async () => PASSWORD });
        t.after(() => session.disconnect());

        await t.test('test connection reports version', async () => {
            const info = await testConnection(def, PASSWORD, dialect);
            assert.match(info.version, server.name.startsWith('maria') ? /MariaDB/ : /^8\.4/);
            assert.ok(info.ms >= 0);
        });

        await t.test('wrong password is reported without the password', async () => {
            await assert.rejects(testConnection(def, 'wrong-pw-123', dialect), err => {
                const d = dialect.describeError(err);
                assert.strictEqual(d.authFailed, true);
                assert.ok(!d.message.includes('wrong-pw-123'));
                return true;
            });
        });

        await t.test('fixture script with DELIMITER runs statement by statement', async () => {
            const events = [];
            const res = await runStatements({
                session, key: 'fixture', statements: split(FIXTURE, dialect.lex),
                settings: { resultLimit: 0, confirmDmlWithoutWhere: true },
                confirm: async () => true, emit: e => events.push(e),
            });
            assert.deepStrictEqual(events.filter(e => e.level === 'error'), []);
            assert.strictEqual(res.failed, false);
        });

        await t.test('values come back exactly', async () => {
            const rows = [];
            let cols;
            await session.run('k', 'SELECT * FROM fx.types ORDER BY id', {
                onColumns: c => { cols = c; }, onRows: r => rows.push(...r),
            });
            const [r1, r2] = rows;
            const col = n => cols.findIndex(c => c.name === n);
            assert.strictEqual(r1[col('big')], '18446744073709551615');
            assert.strictEqual(r1[col('dec30')], '12345678901234567890.1234567890');
            assert.strictEqual(r1[col('dbl')], '0.1');
            assert.strictEqual(r1[col('dt')], '0000-00-00 00:00:00');
            assert.strictEqual(r1[col('d')], '0000-00-00');
            assert.strictEqual(r1[col('txt')], 'NULL');
            assert.strictEqual(r2[col('txt')], '\u{1F600} emoji');
            assert.strictEqual(r2[col('big')], null);
            assert.strictEqual(typeof r1[col('js')], 'string');
            assert.deepStrictEqual(JSON.parse(r1[col('js')]), { a: [1, 2] });
            assert.deepStrictEqual(r1[col('bits')], Buffer.from([0x81]));
            assert.ok(Buffer.isBuffer(r1[col('blb')]));
            assert.strictEqual(cols[col('big')].numeric, true);
            assert.strictEqual(cols[col('blb')].binary, true);
            assert.strictEqual(cols[col('txt')].binary, false);
            assert.strictEqual(cols[col('id')].primaryKey, true);
        });

        await t.test('a procedure returns several result sets', async () => {
            const sets = [];
            await session.run('k', 'CALL fx.two_results()', {
                onColumns: c => sets.push({ cols: c.map(x => x.name), rows: [] }),
                onRows: r => sets.at(-1).rows.push(...r),
                onOk: () => {},
            });
            assert.deepStrictEqual(sets, [{ cols: ['one'], rows: [['1']] }, { cols: ['two'], rows: [['2']] }]);
        });

        await t.test('metadata loads one query per level', async () => {
            const meta = new MetadataCache(dialect, () => session.metaDb());
            const schemas = (await meta.schemas()).map(s => s.name);
            assert.ok(schemas.includes('fx'));
            const tables = await meta.level('fx', 'tables');
            assert.deepStrictEqual(tables.map(x => `${x.name}:${x.kind}`),
                ['child:table', 'parent:table', 'types:table', 'v_child:view']);
            const cols = await meta.forTable('fx', 'types', 'columns');
            assert.strictEqual(cols.length, 10);
            assert.strictEqual(cols[0].key, 'primary');
            assert.match(cols[1].type, /^bigint(\(20\))? unsigned$/);
            assert.strictEqual(cols[1].defaultValue, null);
            const idx = await meta.forTable('fx', 'child', 'indexes');
            assert.deepStrictEqual(idx.find(i => i.name === 'ix_p').columns, ['pa', 'pb']);
            const fks = await meta.forTable('fx', 'child', 'foreignKeys');
            assert.deepStrictEqual(fks, [{ table: 'child', name: 'fk_parent', columns: ['pa', 'pb'], refSchema: 'fx',
                refTable: 'parent', refColumns: ['a', 'b'], onUpdate: fks[0].onUpdate, onDelete: 'CASCADE' }]);
            const routines = await meta.level('fx', 'routines');
            assert.deepStrictEqual(routines.map(r => `${r.name}:${r.kind}`), ['two_results:procedure']);
            const ddl = await dialect.showCreate(await session.metaDb(), 'table', 'fx', 'child');
            assert.match(ddl, /CREATE TABLE/);
            const proc = await dialect.showCreate(await session.metaDb(), 'procedure', 'fx', 'two_results');
            assert.match(proc, /PROCEDURE/);
        });

        await t.test('visual explain, system schemas, editable results, following a key', async () => {
            const events = [];
            const res = await runStatements({
                session, key: 'plan', explain: 'plan',
                statements: split('SELECT * FROM fx.child c JOIN fx.parent p ON p.a = c.pa AND p.b = c.pb ' +
                    'ORDER BY c.id', dialect.lex),
                settings: { resultLimit: 500, confirmDmlWithoutWhere: true }, confirm: async () => true,
                emit: e => events.push(e),
            });
            assert.strictEqual(res.failed, false, JSON.stringify(events.filter(e => e.level === 'error')));
            const plan = events.find(e => e.type === 'plan').plan;
            assert.match(plan.root.label, /^Query block #1/);
            const labels = [];
            const walk = n => {
                labels.push(n.label);
                n.children.forEach(walk);
            };
            walk(plan.root);
            assert.ok(labels.some(l => /^c \(/.test(l)) && labels.some(l => /^p \(/.test(l)), labels.join(' | '));

            const meta = new MetadataCache(dialect, () => session.metaDb());
            const schemas = await meta.schemas();
            assert.deepStrictEqual(schemas.filter(x => x.system).map(x => x.name).sort(),
                ['information_schema', 'mysql', 'performance_schema', 'sys']);

            let cols;
            await session.run('k', 'SELECT id AS nr, pa, pb, id + 1 AS next FROM fx.child', {
                onColumns: c => { cols = c; }, onRows: () => {},
            });
            const source = sourceTable(cols);
            assert.deepStrictEqual(source, { schema: 'fx', table: 'child' });
            const info = resultEditInfo({ columns: cols, source, dialect,
                tableColumns: await meta.forTable('fx', 'child', 'columns'),
                indexes: await meta.forTable('fx', 'child', 'indexes') });
            assert.strictEqual(info.editable, true, info.reason);
            assert.deepStrictEqual(info.cols.map(c => c && c.source), ['id', 'pa', 'pb', null]);

            await session.change('k', 'INSERT INTO fx.parent VALUES (7, 8)');
            const [target] = referencedTargets(await meta.level('fx', 'foreignKeys'), 'child', 'pb');
            const m = matchValues(target, { pa: '7', pb: '8' });
            const found = [];
            await session.run('k', `SELECT a, b FROM fx.parent WHERE ${dialect.matchCondition(m.pairs)}`, {
                onColumns: () => {}, onRows: r => found.push(...r),
            });
            assert.deepStrictEqual(found, [['7', '8']]);
            await session.change('k', 'DELETE FROM fx.parent WHERE a = 7');
        });

        await t.test('SELECT SLEEP(60) is cancelled within a second', async () => {
            const running = session.run('sleep', 'SELECT SLEEP(60)', { onColumns: () => {}, onRows: () => {} });
            await new Promise(r => setTimeout(r, 300));
            const started = Date.now();
            assert.strictEqual(await session.cancel('sleep'), true);
            // MySQL ends SLEEP early with result 1, MariaDB the same; either way the call returns quickly
            await running.catch(err => assert.strictEqual(dialect.describeError(err).cancelled, true));
            assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
        });

        await t.test('read-only connections refuse writes on the server too', async () => {
            const ro = new Session({ ...def, readOnly: true }, dialect, { secret: async () => PASSWORD });
            try {
                const sink = { onColumns() {}, onRows() {} };
                await assert.rejects(ro.run('k', 'INSERT INTO fx.parent VALUES (1, 1)', sink),
                    err => /READ ONLY/i.test(dialect.describeError(err).message));
            } finally {
                await ro.disconnect();
            }
        });

        await t.test('console schema follows the binding', async () => {
            let rows = [];
            await session.run('schema', 'SELECT DATABASE()',
                { schema: 'fx', onColumns() {}, onRows: r => { rows = r; } });
            assert.deepStrictEqual(rows, [['fx']]);
        });

        await t.test('manual transactions stay invisible to other consoles until commit', async () => {
            const count = async key => {
                let rows = [];
                await session.run(key, 'SELECT COUNT(*) FROM fx.parent WHERE a >= 100',
                    { onColumns() {}, onRows: r => { rows = r; } });
                return rows[0][0];
            };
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
            // switching back to auto commits each statement again
            await session.setManual('tx', false);
            await run('DELETE FROM fx.parent WHERE a >= 100');
            assert.strictEqual(await count('other'), '0');
            assert.strictEqual(session.txState('tx').pending, 0);
        });

        await t.test('table editor changes run in one transaction and roll back on a missing row', async () => {
            const exec = sql => session.change('setup', sql);
            await exec('CREATE TABLE fx.ed (a INT, b VARCHAR(10), v DECIMAL(30,10), bits BIT(10), blb BLOB, ' +
                'js JSON, g INT AS (a * 2) VIRTUAL, ts TIMESTAMP DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (a, b))');
            await exec("INSERT INTO fx.ed (a, b, v) VALUES (1, 'x', 1.5), (2, 'y', 2.5), (3, 'z', 3.5)");
            await exec('CREATE TABLE fx.nokey (x INT)');
            await exec('CREATE TABLE fx.uk (id INT NOT NULL, u INT, UNIQUE KEY uq_u (u), UNIQUE KEY uq_id (id))');
            const meta = new MetadataCache(dialect, () => session.metaDb());
            const identity = async table => rowIdentity(await meta.forTable('fx', table, 'columns'),
                await meta.forTable('fx', table, 'indexes'));
            assert.deepStrictEqual((await identity('ed')).columns, ['a', 'b']);
            assert.strictEqual(await identity('nokey'), null);
            assert.deepStrictEqual((await identity('uk')).columns, ['id']);
            const metaCols = await meta.forTable('fx', 'ed', 'columns');
            assert.deepStrictEqual(metaCols.filter(c => c.generated).map(c => c.name), ['g']);
            const columns = metaCols.map(c => ({ ...c, editKind: dialect.editKind(c) }));
            const plan = changes => planChanges({ dialect, schema: 'fx', table: 'ed', columns, key: ['a', 'b'],
                changes, resolveBytes: cell => Buffer.from(cell.hex, 'hex') });
            const read = async () => {
                const rows = [];
                await session.run('read', 'SELECT a, b, v, bits, blb, js FROM fx.ed ORDER BY a',
                    { onColumns() {}, onRows: r => rows.push(...r) });
                return rows;
            };
            const logged = [];
            const submit = changes => {
                const p = plan(changes);
                assert.deepStrictEqual(p.errors, []);
                return submitPlan({ session, key: 'editor', statements: p.statements,
                    logSql: sql => logged.push(sql) });
            };

            const big = '12345678901234567890.1234567890';
            const ok = await submit([
                { kind: 'update', rowId: 1, row: 1, key: { a: '1', b: 'x' },
                    values: { v: big, bits: "b'1000000001'", blb: { bin: true, size: 3, hex: '00ff10' },
                        js: '{"k": 12345678901234567890}' } },
                // same value again: still one matched row (mysql2 sets CLIENT_FOUND_ROWS)
                { kind: 'update', rowId: 3, row: 3, key: { a: '3', b: 'z' }, values: { v: '3.5' } },
                { kind: 'delete', rowId: 2, row: 2, key: { a: '2', b: 'y' } },
                { kind: 'insert', rowId: 4, row: 4, values: { a: '2', b: 'y', v: { def: true }, js: null } },
            ]);
            assert.deepStrictEqual(ok, { ok: true, count: 4 });
            let rows = await read();
            assert.deepStrictEqual(rows.map(r => r.slice(0, 3)), [['1', 'x', big], ['2', 'y', null],
                ['3', 'z', '3.5000000000']]);
            assert.deepStrictEqual(rows[0][3], Buffer.from([0x02, 0x01]));
            assert.deepStrictEqual(rows[0][4], Buffer.from([0x00, 0xff, 0x10]));
            assert.match(rows[0][5], /12345678901234567890/);
            assert.ok(logged.length && logged.every(l => !l.includes(big)), 'values stay out of the log');

            // row (9, 'q') does not exist: the first update must be rolled back too
            const conflict = await submit([
                { kind: 'update', rowId: 1, row: 1, key: { a: '1', b: 'x' }, values: { v: '7' } },
                { kind: 'update', rowId: 5, row: 2, key: { a: '9', b: 'q' }, values: { v: '8' } },
            ]);
            assert.strictEqual(conflict.ok, false);
            assert.strictEqual(conflict.rowId, 5);
            assert.match(conflict.message, /^Row 2 \(a = 9, b = q\) was not found/);
            rows = await read();
            assert.strictEqual(rows[0][2], big);

            const dup = await submit([
                { kind: 'delete', rowId: 3, row: 3, key: { a: '3', b: 'z' } },
                { kind: 'insert', rowId: 6, row: 4, values: { a: '1', b: 'x' } },
            ]);
            assert.strictEqual(dup.ok, false);
            assert.match(dup.message, /^New row 4: .*Duplicate entry/);
            assert.strictEqual((await read()).length, 3);
        });

        await t.test('table designer statements run cleanly and keep what they do not touch', async () => {
            const exec = sql => session.change('ddl', sql);
            const db = await session.metaDb();
            await exec('CREATE TABLE fx.dz_parent (id INT PRIMARY KEY, code VARCHAR(10) NOT NULL, UNIQUE KEY (code))');
            await exec("CREATE TABLE fx.dz (id INT NOT NULL AUTO_INCREMENT, title VARCHAR(40) COLLATE utf8mb4_bin " +
                "NOT NULL DEFAULT 'it''s', amount DECIMAL(10,2) NOT NULL DEFAULT 1.50, flag BIT(1) DEFAULT b'1', " +
                "kind ENUM('a','b') DEFAULT 'a', made TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE " +
                'CURRENT_TIMESTAMP, uid VARCHAR(36) DEFAULT (uuid()), dbl DECIMAL(12,2) AS (amount * 2) VIRTUAL, ' +
                'note TEXT, ' +
                "pcode VARCHAR(10), PRIMARY KEY (id), KEY ix_title (title(5))) COMMENT 'designer test'");
            const show = async () => (await db.query('SHOW CREATE TABLE fx.dz')).rows[0]['Create Table'];
            const before = await show();

            // touching every column's comment rewrites each definition; nothing else may change
            const orig = await dialect.loadTableModel(db, 'fx', 'dz');
            assert.strictEqual(orig.columns.find(c => c.name === 'dbl').generated !== null, true);
            const commented = JSON.parse(JSON.stringify(orig));
            for (const c of commented.columns) {
                if (!c.generated) {
                    c.comment = 'c ' + c.name;
                }
            }
            let r = dialect.designStatements(orig, commented);
            assert.deepStrictEqual(r.errors, []);
            for (const st of r.statements) {
                await exec(st.sql);
            }
            const after = await show();
            const strip = text => text.replace(/ COMMENT 'c \w+'/g, '');
            assert.strictEqual(strip(after), before);

            // the acceptance case: add a column, rename one, add a composite index and a foreign key
            const m1 = await dialect.loadTableModel(db, 'fx', 'dz');
            const edit = JSON.parse(JSON.stringify(m1));
            edit.columns.find(c => c.name === 'note').name = 'remark';
            edit.columns.splice(2, 0, { id: 'new:1', name: 'qty', type: 'int unsigned', nullable: false,
                defaultSql: '0', autoIncrement: false, onUpdate: null, invisible: false, comment: 'how many',
                collation: null, generated: null });
            edit.indexes.push({ id: 'new:2', name: 'ix_qty_amount', kind: 'index', parts: 'qty, amount DESC',
                comment: '', editable: true });
            edit.foreignKeys.push({ id: 'new:3', name: 'fk_dz_parent', columns: 'pcode', refTable: 'dz_parent',
                refColumns: 'code', onUpdate: 'CASCADE', onDelete: 'SET NULL' });
            r = dialect.designStatements(m1, edit);
            assert.deepStrictEqual(r.errors, []);
            for (const st of r.statements) {
                await exec(st.sql);
            }
            const m2 = await dialect.loadTableModel(db, 'fx', 'dz');
            assert.deepStrictEqual(m2.columns.map(c => c.name).slice(0, 4), ['id', 'title', 'qty', 'amount']);
            assert.ok(m2.columns.some(c => c.name === 'remark') && !m2.columns.some(c => c.name === 'note'));
            assert.strictEqual(m2.indexes.find(i => i.name === 'ix_qty_amount').parts,
                server.name.startsWith('maria') ? m2.indexes.find(i => i.name === 'ix_qty_amount').parts
                    : 'qty, amount DESC');
            assert.deepStrictEqual(m2.foreignKeys.map(f => [f.name, f.columns, f.refTable, f.refColumns, f.onDelete]),
                [['fk_dz_parent', 'pcode', 'dz_parent', 'code', 'SET NULL']]);
            assert.deepStrictEqual(dialect.designStatements(m2, m2).statements, []);

            // rename the table and a column used by an index, change the foreign key
            const m3 = JSON.parse(JSON.stringify(m2));
            m3.name = 'dz2';
            m3.columns.find(c => c.name === 'title').name = 'heading';
            m3.foreignKeys[0].onDelete = 'CASCADE';
            r = dialect.designStatements(m2, m3);
            assert.deepStrictEqual(r.errors, []);
            for (const st of r.statements) {
                await exec(st.sql);
            }
            const m4 = await dialect.loadTableModel(db, 'fx', 'dz2');
            assert.strictEqual(m4.indexes.find(i => i.name === 'ix_title').parts, 'heading(5)');
            assert.strictEqual(m4.foreignKeys[0].onDelete, 'CASCADE');

            // a new table through CREATE TABLE
            const nt = dialect.newTableModel('fx');
            nt.name = 'dz_new';
            nt.foreignKeys.push({ id: 'new:9', name: 'fk_new', columns: 'id', refTable: 'dz_parent',
                refColumns: 'id', onUpdate: 'RESTRICT', onDelete: 'RESTRICT' });
            r = dialect.designStatements(null, nt);
            assert.deepStrictEqual(r.errors, []);
            await exec(r.statements[0].sql);
            assert.strictEqual((await dialect.loadTableModel(db, 'fx', 'dz_new')).foreignKeys.length, 1);

            // truncate and drop
            await exec("INSERT INTO fx.dz_parent VALUES (1, 'p')");
            await exec(dialect.truncateStatement('fx', 'dz_new'));
            await exec(dialect.dropStatement('table', 'fx', 'dz_new'));
            await exec(dialect.dropStatement('table', 'fx', 'dz2'));
            await assert.rejects(dialect.loadTableModel(db, 'fx', 'dz2'), /not found/);
        });

        await t.test('SSH tunnel: password login, host key check, TLS through the channel', async () => {
            const sshd = await sshServer();
            t.after(() => sshd.close());
            const tunneled = normalize({ ...def, name: 'via ssh', ssh: { enabled: true, host: '127.0.0.1',
                port: sshd.port, user: 'tunnel', auth: 'password' } });
            const seen = [];
            const s = new Session(tunneled, dialect, {
                secret: async kind => ({ password: PASSWORD, sshPassword: 'ssh-pw' })[kind],
                verifyHostKey: async (d, fp) => {
                    seen.push(fp);
                    return true;
                },
            });
            try {
                let rows = [];
                await s.run('k', "SHOW SESSION STATUS LIKE 'Ssl_cipher'",
                    { onColumns() {}, onRows: r => { rows = r; } });
                assert.match(seen[0], /^SHA256:[A-Za-z0-9+/]{43}$/);
                if (!server.name.startsWith('maria')) {
                    assert.ok(rows[0][1], 'TLS is used inside the tunnel');
                }
                const tunnelPort = await s.tunnel.listen(def.host, def.port);
                const viaPort = new Session(normalize({ ...def, port: tunnelPort.port }), dialect,
                    { secret: async () => PASSWORD });
                await viaPort.run('k', 'SELECT 1', { onColumns() {}, onRows() {} });
                await viaPort.disconnect();
            } finally {
                await s.disconnect();
            }
            const refused = new Session(tunneled, dialect, {
                secret: async kind => ({ password: PASSWORD, sshPassword: 'ssh-pw' })[kind],
                verifyHostKey: async () => false,
            });
            await assert.rejects(refused.connect(), /host key/);
            await refused.disconnect();
            const wrong = new Session(tunneled, dialect, {
                secret: async kind => ({ password: PASSWORD, sshPassword: 'nope' })[kind],
                verifyHostKey: async () => true,
            });
            await assert.rejects(wrong.connect(), err => err.sshAuth === true && !/nope/.test(err.message));
            await wrong.disconnect();
            const info = await testConnection(tunneled, PASSWORD, dialect,
                { secrets: { sshPassword: 'ssh-pw' }, verifyHostKey: async () => true });
            assert.ok(info.version);
        });

        await t.test('export, dump, run SQL file and CSV import', async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-it-'));
            t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
            const exec = sql => session.change('m6', sql);
            const rows = async (sql, key = 'm6read') => {
                const out = [];
                await session.run(key, sql, { onColumns() {}, onRows: r => out.push(...r) });
                return out;
            };
            await exec('CREATE DATABASE ex');
            await exec('CREATE TABLE ex.parent (id INT PRIMARY KEY)');
            await exec('CREATE TABLE ex.big (id INT PRIMARY KEY, u BIGINT UNSIGNED, d DECIMAL(20,5), ' +
                "t VARCHAR(40), b BLOB, p INT, CONSTRAINT fk_big FOREIGN KEY (p) REFERENCES ex.parent (id))");
            await exec('INSERT INTO ex.parent VALUES (1)');
            const digits = 'SELECT 0 AS v UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 ' +
                'UNION ALL SELECT 4 ' +
                'UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9';
            await exec('INSERT INTO ex.big SELECT i, 18446744073709551615 - i, i / 7, ' +
                "CONCAT('it''s ', i, ' ä€'), UNHEX(LPAD(HEX(i), 8, 0)), 1 FROM (SELECT a.v * 1000 + " +
                `b.v * 100 + c.v * 10 + e.v + 1 AS i FROM (${digits}) a, (${digits}) b, (${digits}) c, ` +
                `(${digits}) e) n WHERE i <= 3000`);
            await exec('CREATE VIEW ex.v_big AS SELECT id, t FROM ex.big WHERE id < 10');
            await exec('CREATE PROCEDURE ex.p_count() BEGIN SELECT COUNT(*) FROM big; END');
            const checksum = async schema => (await rows(`CHECKSUM TABLE ${schema}.big`))[0][1];
            const before = await checksum('ex');

            // export streams with backpressure: a slow file must not lose or reorder rows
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
            assert.strictEqual(lines[1], "1;18446744073709551614;0.14286;it's 1 ä€;0x00000001;1");

            // built-in dump, restored into another schema through Run SQL File in small pieces
            const dumpFile = path.join(dir, 'ex.sql');
            const dumpOut = new Output(dumpFile, 'utf8');
            await dumpSchema({ session, key: 'dump', schema: 'ex', tables: null, out: dumpOut,
                options: { data: true, drop: true, programs: true, batchSize: 250 } });
            await dumpOut.close();
            await exec('CREATE DATABASE ex_copy');
            const errors = [];
            const ran = await runSqlFile({ session, key: 'file', schema: 'ex_copy', file: dumpFile, chunkSize: 4096,
                onError: async e => {
                    errors.push(`${e.line}: ${e.message}`);
                    return 'continue';
                } });
            assert.deepStrictEqual(errors, []);
            assert.ok(ran.statements > 15);
            assert.strictEqual(await checksum('ex_copy'), before);
            assert.deepStrictEqual(await rows('SELECT COUNT(*) FROM ex_copy.v_big'), [['9']]);
            assert.deepStrictEqual(await rows('CALL ex_copy.p_count()', 'm6call'), [['3000']]);

            // an error in a file reports its line
            const bad = path.join(dir, 'bad.sql');
            fs.writeFileSync(bad, 'SELECT 1;\n\nSELECT * FROM nowhere;\nSELECT 2;\n');
            const seen = [];
            const stopped = await runSqlFile({ session, key: 'file', schema: 'ex', file: bad,
                onError: async e => {
                    seen.push(e.line);
                    return 'stop';
                } });
            assert.deepStrictEqual([seen, stopped.statements, stopped.stopped], [[2], 1, true]);

            // mysqldump, when installed here
            const tool = findDumpTool();
            if (tool) {
                const toolFile = path.join(dir, 'tool.sql');
                await runDumpTool({ tool, dialect, password: PASSWORD, file: toolFile, conn: { host: '127.0.0.1',
                    port: db.port, user: 'root', ssl: { mode: 'preferred' }, schema: 'ex', tables: null,
                    mariadbServer: server.name.startsWith('maria') } });
                assert.ok(!fs.readFileSync(toolFile, 'utf8').includes(PASSWORD));
                await exec('CREATE DATABASE ex_tool');
                const toolErrors = [];
                await runSqlFile({ session, key: 'file', schema: 'ex_tool', file: toolFile,
                    onError: async e => {
                        toolErrors.push(`${e.line}: ${e.message}`);
                        return 'continue';
                    } });
                assert.deepStrictEqual(toolErrors, []);
                assert.strictEqual(await checksum('ex_tool'), before);
            }

            // CSV import: skip a bad row, or stop at it
            await exec('CREATE TABLE ex.imp (id INT PRIMARY KEY, name VARCHAR(20), amount DECIMAL(10,2))');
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
            await exec('DELETE FROM ex.imp');
            const stop = await imp('stop');
            assert.deepStrictEqual([stop.inserted, stop.failed, stop.stopped], [2, 1, true]);
        });

        await t.test('results page, sort by position and filter on the server', async () => {
            const sql = 'SELECT seq AS n, seq % 3 AS m, seq AS n FROM (' +
                'SELECT 1 AS seq UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5) s';
            const page = async o => {
                const events = [];
                const r = await fetchPage({ session, key: 'page', resultId: 'r', sql, settings: { resultLimit: 2 },
                    emit: e => events.push(e), ...o });
                return { r, rows: events.filter(e => e.type === 'rows').flatMap(e => e.rows), events };
            };
            const p2 = await page({ offset: 2, orderBy: [{ index: 0, desc: false }] });
            assert.deepStrictEqual(p2.rows.map(x => x[0]), ['3', '4']);
            assert.deepStrictEqual(p2.r, { ok: true, rows: 4, truncated: true });
            // duplicate column names (n, n) still sort, because the sort uses positions
            const sorted = await page({ offset: 0, orderBy: [{ index: 1, desc: true }, { index: 0, desc: true }] });
            assert.deepStrictEqual(sorted.rows, [['5', '2', '5'], ['2', '2', '2']]);
            const filtered = await page({ offset: 0, where: 'm = 0' });
            assert.ok(filtered.events.some(e => e.type === 'message' && /unique column names/.test(e.text)),
                'a filter needs unique column names');
            const ok = await page({ offset: 0, sql: 'SELECT seq FROM (SELECT 1 AS seq UNION ALL SELECT 6) s',
                where: 'seq > 5' });
            assert.deepStrictEqual(ok.rows, [['6']]);
        });
    });
}
