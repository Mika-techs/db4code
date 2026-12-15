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
