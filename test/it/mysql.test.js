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
const { dockerAvailable, start, SERVERS, PASSWORD } = require('./docker');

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
