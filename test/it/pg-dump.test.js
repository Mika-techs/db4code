'use strict';
// Built-in PostgreSQL dump and pg_dump against throwaway servers: dump a schema, restore it with Run SQL File into
// another schema (or database), compare rows and objects.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dialect = require('../../src/dialect/pg');
const { Session } = require('../../src/session');
const { normalize } = require('../../src/connections');
const { Output } = require('../../src/export/output');
const { dumpSchema, findDumpTool, runDumpTool } = require('../../src/export/dump');
const { runSqlFile } = require('../../src/sqlfile');
const { dockerAvailable, startPostgres, PG_SERVERS, PASSWORD } = require('./docker');

const hasDocker = dockerAvailable();

// serial and identity keys, bytea, jsonb, numeric, a generated column, two tables referencing each other, a view
// on a view (named so that it sorts first), overloaded functions and a trigger that would change restored rows
const FIXTURE = `
CREATE SCHEMA app;
CREATE TYPE app.tier AS ENUM ('basic', 'it''s gold');
CREATE DOMAIN app.positive AS integer NOT NULL CHECK (VALUE > 0);
CREATE TABLE app.customers (
    id serial PRIMARY KEY,
    name text NOT NULL,
    tier app.tier DEFAULT 'basic',
    tiers app.tier[],
    score app.positive DEFAULT 1,
    photo bytea,
    meta jsonb,
    balance numeric(30, 10),
    big bigint,
    flag boolean,
    born date
);
COMMENT ON TABLE app.customers IS 'People who order';
CREATE INDEX customers_name ON app.customers (lower(name));
CREATE TABLE app.orders (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_id integer NOT NULL REFERENCES app.customers (id) ON DELETE CASCADE,
    total numeric(12, 2),
    qty integer,
    double_qty integer GENERATED ALWAYS AS (qty * 2) STORED,
    note text
);
CREATE TABLE app.dept (id integer PRIMARY KEY, head_id integer, name text);
CREATE TABLE app.emp (id integer PRIMARY KEY, dept_id integer REFERENCES app.dept (id), name text);
ALTER TABLE app.dept ADD CONSTRAINT dept_head FOREIGN KEY (head_id) REFERENCES app.emp (id);
CREATE SEQUENCE app.ticket START 100;
CREATE TABLE app.tickets (no bigint DEFAULT nextval('app.ticket'), label text);
CREATE VIEW app.v_orders AS
    SELECT o.id, c.name, o.total FROM app.orders o JOIN app.customers c ON c.id = o.customer_id;
CREATE VIEW app.a_big AS SELECT * FROM app.v_orders WHERE total > 100;
CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.note := coalesce(NEW.note, '') || '!';
    RETURN NEW;
END
$$;
CREATE TRIGGER orders_touch BEFORE INSERT ON app.orders FOR EACH ROW EXECUTE FUNCTION app.touch();
CREATE FUNCTION app.add(a integer, b integer) RETURNS integer LANGUAGE sql AS 'SELECT a + b';
CREATE FUNCTION app.add(a numeric, b numeric) RETURNS numeric LANGUAGE sql AS 'SELECT a + b + 0';
CREATE PROCEDURE app.reset_note() LANGUAGE sql AS $$ UPDATE app.orders SET note = NULL $$;

INSERT INTO app.customers (name, photo, meta, balance, big, flag, born)
SELECT 'c' || i || CASE WHEN i % 7 = 0 THEN E' it''s \\\\ "q" ä€\\n' ELSE '' END,
    CASE WHEN i % 5 = 0 THEN NULL ELSE decode(lpad(to_hex(i), 8, '0') || '00ff27', 'hex') END,
    jsonb_build_object('i', i, 'tags', jsonb_build_array('a', 'ü'), 'big', 12345678901234567890),
    (i * 1234567.0123456789)::numeric(30, 10), 9223372036854775807 - i, i % 2 = 0, DATE '2020-02-29' + i
FROM generate_series(1, 700) i;
INSERT INTO app.customers (name, tier, tiers, score) VALUES ('no extras', 'it''s gold', '{basic,"it''s gold"}', 7);
INSERT INTO app.orders (customer_id, total, qty, note)
SELECT 1 + i % 700, i * 1.5, i, CASE WHEN i % 3 = 0 THEN NULL ELSE 'n' || i END FROM generate_series(1, 1200) i;
DELETE FROM app.orders WHERE id % 10 = 0;
INSERT INTO app.dept VALUES (1, NULL, 'a'), (2, NULL, 'b');
INSERT INTO app.emp VALUES (10, 1, 'x'), (20, 2, 'y');
UPDATE app.dept SET head_id = id * 10;
SELECT nextval('app.ticket') FROM generate_series(1, 5);
INSERT INTO app.tickets (label) VALUES ('t1'), ('t2');
`;

const TABLES = ['customers', 'orders', 'dept', 'emp', 'tickets'];

/** A pg_dump on the PATH that runs the client of `image` in Docker, for hosts without PostgreSQL's tools. */
function dockerPgDump(dir, image) {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const script = path.join(bin, 'pg_dump');
    fs.writeFileSync(script, `#!/bin/sh
set -e
mount=""
if [ -n "$PGPASSFILE" ]; then
    d=$(dirname "$PGPASSFILE")
    mount="-v $d:$d:ro"
fi
exec docker run --rm --network host -e PGPASSFILE -e PGPASSWORD -e PGSSLMODE $mount ${image} pg_dump "$@"
`, { mode: 0o755 });
    return bin;
}

for (const server of PG_SERVERS) {
    test(server.name, { skip: !hasDocker && 'Docker not available', timeout: 300000 }, async t => {
        const db = await startPostgres(server);
        t.after(() => db.stop());
        const def = normalize({ name: server.name, dialect: 'postgres', host: '127.0.0.1', port: db.port,
            user: 'postgres', database: 'postgres', ssl: { mode: 'disabled' } });
        const sessions = [];
        const sessionFor = database => {
            const s = new Session(def, dialect, { secret: async () => PASSWORD, database });
            sessions.push(s);
            return s;
        };
        t.after(() => Promise.all(sessions.map(s => s.disconnect())));
        const session = sessionFor('postgres');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-pgdump-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

        const exec = async (s, sql) => (await s.metaDb()).query(sql);
        await exec(session, FIXTURE);

        // what has to come back: every row of every table and view, the objects, sequence positions, and the
        // properties of columns that a careless restore loses
        const snapshot = async (s, schema) => {
            const meta = await s.metaDb();
            const out = {};
            for (const name of [...TABLES, 'v_orders', 'a_big']) {
                const r = await meta.query(`SELECT count(*) AS n, md5(coalesce(string_agg(x::text, '|' ` +
                    `ORDER BY x::text), '')) AS sum FROM ${dialect.qualify(schema, name)} x`);
                out[name] = `${r.rows[0].n}:${r.rows[0].sum}`;
            }
            out.tables = (await dialect.listTables(meta, schema)).map(x => `${x.kind}:${x.name}`);
            out.routines = (await dialect.listRoutines(meta, schema)).map(x => `${x.kind}:${x.name}(${x.args})`);
            out.triggers = (await dialect.listTriggers(meta, schema)).map(x => `${x.table}.${x.name}`);
            out.sequences = (await meta.query('SELECT sequencename AS name, last_value::text AS v FROM pg_sequences ' +
                'WHERE schemaname = $1 ORDER BY 1', [schema])).rows.map(x => `${x.name}=${x.v}`);
            out.columns = (await meta.query("SELECT c.relname || '.' || a.attname || ':' || " +
                "a.attidentity::text || ':' || a.attgenerated::text || ':' || " +
                "coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS x FROM pg_attribute a " +
                'JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace ' +
                'LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum ' +
                "WHERE n.nspname = $1 AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1",
            [schema])).rows.map(x => x.x.split(dialect.quoteIdent(schema) + '.').join('').split(schema + '.')
                .join(''));
            out.constraints = (await meta.query('SELECT conrelid::regclass::text AS t, conname AS name, contype AS k ' +
                'FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1 ' +
                'ORDER BY 2', [schema])).rows.map(x => `${x.k}:${x.name}`);
            out.indexes = (await meta.query('SELECT indexname AS name FROM pg_indexes WHERE schemaname = $1 ' +
                'ORDER BY 1', [schema])).rows.map(x => x.name);
            return out;
        };
        const restore = async (s, file, schema) => {
            const errors = [];
            const ran = await runSqlFile({ session: s, key: 'file', schema, file, chunkSize: 4096,
                onError: async e => {
                    errors.push(`${e.line}: ${e.message}`);
                    return 'continue';
                } });
            assert.deepStrictEqual(errors, []);
            return ran;
        };
        const dump = async (file, tables, options) => {
            const out = new Output(file, 'utf8');
            const r = await dumpSchema({ session, key: 'dump', schema: 'app', tables, out,
                options: { data: true, drop: false, programs: true, batchSize: 250, ...options } });
            await out.close();
            return r;
        };
        const before = await snapshot(session, 'app');
        assert.strictEqual(before.customers.split(':')[0], '701');

        await t.test('built-in dump restores into another schema', async () => {
            const file = path.join(dir, 'app.sql');
            const r = await dump(file, null, { drop: true });
            assert.deepStrictEqual([r.tables, r.views, r.rows], [5, 2, 701 + 1080 + 2 + 2 + 2]);
            const text = fs.readFileSync(file, 'utf8');
            // only routine bodies keep what their author wrote
            assert.deepStrictEqual(text.match(/.*("app"\.|\bapp\.).*/g),
                ['AS $procedure$ UPDATE app.orders SET note = NULL $procedure$;']);
            assert.ok(!/;;/.test(text), 'no doubled terminators');
            // the view that reads another view comes after it, functions before views, triggers last
            assert.ok(text.indexOf('-- View v_orders') < text.indexOf('-- View a_big'));
            assert.ok(text.indexOf('-- Function touch()') < text.indexOf('-- View v_orders'));
            assert.ok(text.indexOf('-- Trigger orders_touch') > text.lastIndexOf('INSERT INTO'));
            assert.match(text, /-- Function add\(a integer, b integer\)/);

            await exec(session, 'CREATE SCHEMA "Copy"');
            await restore(session, file, 'Copy');
            assert.deepStrictEqual(await snapshot(session, 'Copy'), before);
            // drop: true makes the file run again over what it restored
            await restore(session, file, 'Copy');
            assert.deepStrictEqual(await snapshot(session, 'Copy'), before);

            // sequences carry on where the source stopped; ALWAYS identity is ALWAYS again
            const meta = await session.metaDb();
            const ids = await meta.query('INSERT INTO "Copy".customers (name) VALUES ($1) RETURNING id', ['new']);
            assert.strictEqual(ids.rows[0].id, '702');
            await assert.rejects(meta.query('INSERT INTO "Copy".orders (id, customer_id) VALUES (1, 1)'),
                /cannot insert (a non-DEFAULT value )?into column "id"/);
            const proc = await meta.query('SELECT "Copy".add(2, 3) AS a, "Copy".add(1.5, 1) AS b');
            assert.deepStrictEqual(proc.rows[0], { a: '5', b: '2.5' });
        });

        await t.test('built-in dump of some tables brings their sequences and trigger functions', async () => {
            const file = path.join(dir, 'part.sql');
            const r = await dump(file, ['customers', 'orders', 'v_orders']);
            assert.deepStrictEqual([r.tables, r.views], [2, 1]);
            const text = fs.readFileSync(file, 'utf8');
            assert.ok(!text.includes('ticket') && !text.includes('add('));
            await exec(session, 'CREATE SCHEMA part');
            await restore(session, file, 'part');
            const meta = await session.metaDb();
            const sum = async (schema, name) => (await meta.query("SELECT md5(string_agg(x::text, '|' " +
                `ORDER BY x::text)) AS s FROM ${schema}.${name} x`)).rows[0].s;
            for (const name of ['customers', 'orders', 'v_orders']) {
                assert.strictEqual(await sum('part', name), await sum('app', name), name);
            }
            assert.deepStrictEqual((await dialect.listTables(meta, 'part')).map(x => x.name),
                ['customers', 'orders', 'v_orders']);
            assert.deepStrictEqual((await dialect.listTriggers(meta, 'part')).map(x => x.name), ['orders_touch']);
        });

        await t.test('pg_dump (in Docker) gets the password only through a passfile', async () => {
            let bin = null;
            let tool = findDumpTool(dialect);
            if (!tool) {
                bin = dockerPgDump(dir, server.image);
                process.env.PATH = bin + path.delimiter + process.env.PATH;
                tool = findDumpTool(dialect);
            }
            t.after(() => {
                if (bin) {
                    process.env.PATH = process.env.PATH.split(path.delimiter).filter(x => x !== bin)
                        .join(path.delimiter);
                }
            });
            assert.ok(tool && tool.command === 'pg_dump' && /^\d+\.\d+/.test(tool.version), JSON.stringify(tool));
            const file = path.join(dir, 'tool.sql');
            const saved = process.env.PGPASSWORD;
            process.env.PGPASSWORD = 'not-this-one';
            try {
                await runDumpTool({ tool, dialect, password: PASSWORD, file, conn: { host: '127.0.0.1', port: db.port,
                    user: 'postgres', database: 'postgres', ssl: { mode: 'disabled' }, schema: 'app', tables: null,
                    batchSize: 100 } });
            } finally {
                if (saved === undefined) {
                    delete process.env.PGPASSWORD;
                } else {
                    process.env.PGPASSWORD = saved;
                }
            }
            const text = fs.readFileSync(file, 'utf8');
            assert.ok(!text.includes(PASSWORD));
            assert.ok(!/^\\/m.test(text), 'no psql meta-commands');
            assert.ok(!/COPY .* FROM stdin/.test(text));
            // pg_dump names the schema everywhere: the file restores into a database without it
            await exec(session, 'CREATE DATABASE restored');
            const other = sessionFor('restored');
            await restore(other, file, undefined);
            assert.deepStrictEqual(await snapshot(other, 'app'), before);

            await assert.rejects(runDumpTool({ tool, dialect, password: 'wrong-pw-7731', file, conn: {
                host: '127.0.0.1', port: db.port, user: 'postgres', database: 'postgres', ssl: { mode: 'disabled' },
                schema: 'app' } }),
            err => /pg_dump failed/.test(err.message) && !err.message.includes('wrong-pw-7731'));
        });
    });
}
