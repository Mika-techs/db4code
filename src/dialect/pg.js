'use strict';
// PostgreSQL dialect. The only place that knows PostgreSQL SQL, its catalogs and the `pg` driver. A connection is
// bound to one database; the explorer opens one session per database (connection → database → schema).

const fs = require('fs');
const pg = require('pg');
const Cursor = require('pg-cursor');
const sqlFormatter = require('sql-formatter');
const { tokenize, significant } = require('../tokenizer');
const common = require('./common');
const { parsePgPlan } = require('./plan');

const lex = {
    stringQuotes: ["'"],
    identQuotes: ['"'],
    hashComments: false,
    dashCommentNeedsSpace: false,
    backslashEscapes: false,
    delimiterCommand: false,
    executableComments: false,
    dollarQuotes: true,
    escapeStrings: true,
};

function quoteIdent(name) {
    return '"' + String(name).split('"').join('""') + '"';
}

// standard_conforming_strings is on (the default since 9.1): backslashes are plain characters
function quoteString(s) {
    return "'" + String(s).replace(/'/g, "''") + "'";
}

function qualify(schema, name) {
    return schema ? quoteIdent(schema) + '.' + quoteIdent(name) : quoteIdent(name);
}

function unquoteIdent(text) {
    if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
        return text.slice(1, -1).split('""').join('"');
    }
    // unquoted names fold to lower case
    return text.toLowerCase();
}

/**
 * SQL literal for a result cell: NULL, a bytea literal for bytes, digits as they are for numeric columns, else a
 * string.
 */
function sqlLiteral(cell, numeric) {
    if (cell === null || cell === undefined) {
        return 'NULL';
    }
    if (typeof cell === 'object') {
        return "'\\x" + cell.hex + "'::bytea";
    }
    if (numeric && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(cell)) {
        return cell;
    }
    return quoteString(cell);
}

/** A routine reference `name(args)` as kept in explorer nodes: the name quoted, the argument types as they are. */
function routineRef(schema, ref) {
    const at = ref.indexOf('(');
    return at < 0 ? qualify(schema, ref) : qualify(schema, ref.slice(0, at)) + ref.slice(at);
}

// ---------------------------------------------------------------- types

// Built-in type OIDs (fixed since PostgreSQL 8). Other types are looked up in pg_type.
const TYPE_OIDS = {
    16: 'bool', 17: 'bytea', 18: 'char', 19: 'name', 20: 'int8', 21: 'int2', 23: 'int4', 24: 'regproc', 25: 'text',
    26: 'oid', 114: 'json', 142: 'xml', 600: 'point', 650: 'cidr', 700: 'float4', 701: 'float8', 790: 'money',
    829: 'macaddr', 869: 'inet', 1000: '_bool', 1001: '_bytea', 1005: '_int2', 1007: '_int4', 1009: '_text',
    1015: '_varchar', 1016: '_int8', 1021: '_float4', 1022: '_float8', 1042: 'bpchar', 1043: 'varchar', 1082: 'date',
    1083: 'time', 1114: 'timestamp', 1115: '_timestamp', 1182: '_date', 1184: 'timestamptz', 1186: 'interval',
    1231: '_numeric', 1266: 'timetz', 1560: 'bit', 1562: 'varbit', 1700: 'numeric', 2205: 'regclass',
    2249: 'record', 2278: 'void', 2950: 'uuid', 2951: '_uuid', 3802: 'jsonb', 3807: '_jsonb', 4089: 'regnamespace',
};
const NUMERIC_OIDS = new Set([20, 21, 23, 26, 700, 701, 1700]);
const BYTEA = 17;
const BOOL = 16;

const typeMapping = {
    name: oid => TYPE_OIDS[oid] || String(oid),
    isNumeric: oid => NUMERIC_OIDS.has(Number(oid)),
};

const parseBytea = pg.types.getTypeParser(BYTEA, 'text');

// Every value stays the server's text (exact int8 and numeric, dates without time zone conversion, JSON as written);
// bytea becomes a Buffer and booleans read true / false.
const types = {
    getTypeParser(oid, format) {
        if (format === 'binary') {
            return v => v;
        }
        if (oid === BYTEA) {
            return parseBytea;
        }
        if (oid === BOOL) {
            return v => (v === 't' ? 'true' : v === 'f' ? 'false' : v);
        }
        return v => v;
    },
};

function columnInfo(f, names) {
    const table = names && names.tables.get(f.tableID);
    const type = TYPE_OIDS[f.dataTypeID] || (names && names.types.get(f.dataTypeID)) || String(f.dataTypeID);
    return {
        name: f.name,
        type,
        numeric: NUMERIC_OIDS.has(f.dataTypeID),
        binary: f.dataTypeID === BYTEA,
        schema: table ? table.schema : null,
        table: table ? table.name : null,
        column: table ? table.columns[f.columnID] || null : null,
        notNull: false,
        primaryKey: false,
        uniqueKey: false,
        autoIncrement: false,
    };
}

// ---------------------------------------------------------------- driver

function readOptional(file) {
    return file ? fs.readFileSync(file) : undefined;
}

/** `pg` `ssl` option for an SSL mode: false for none. */
function sslOptions(ssl) {
    const mode = (ssl && ssl.mode) || 'preferred';
    if (mode === 'disabled') {
        return false;
    }
    const files = {
        ca: readOptional(ssl && ssl.ca), cert: readOptional(ssl && ssl.cert), key: readOptional(ssl && ssl.key),
    };
    for (const k of Object.keys(files)) {
        if (files[k] === undefined) {
            delete files[k];
        }
    }
    if (mode === 'verify-ca') {
        // the chain is checked, the host name is not
        return { ...files, rejectUnauthorized: true, checkServerIdentity: () => undefined };
    }
    if (mode === 'verify-full') {
        return { ...files, rejectUnauthorized: true };
    }
    return { ...files, rejectUnauthorized: false };
}

/** An SSH channel made to look like the net.Socket `pg` expects to connect itself. */
function asSocket(channel) {
    channel.setNoDelay = () => channel;
    channel.setKeepAlive = () => channel;
    channel.connect = () => {
        process.nextTick(() => channel.emit('connect'));
        return channel;
    };
    return channel;
}

/** Line (1-based) of a character position (1-based) in a statement, as PostgreSQL reports errors. */
function lineOf(sql, position) {
    const p = Number(position);
    if (!sql || !Number.isInteger(p) || p < 1) {
        return null;
    }
    return sql.slice(0, p - 1).split('\n').length;
}

class PgConnection {
    constructor(raw, version) {
        this.raw = raw;
        this.threadId = raw.processID;
        this.version = version;
        this.flavor = 'postgres';
        this.closed = false;
        this.onClose = null;
        this.txStatus = 'I'; // from ReadyForQuery: I idle, T in a transaction, E in a failed transaction
        this.metaDb = null; // set by the session: names of tables and types in result columns are looked up there
        this.names = { tables: new Map(), types: new Map() };
        const closed = err => {
            if (!this.closed) {
                this.closed = true;
                if (this.onClose) {
                    this.onClose(err);
                }
            }
        };
        raw.on('error', closed);
        raw.on('end', () => closed(null));
        raw.connection.on('readyForQuery', msg => {
            this.txStatus = msg.status;
        });
    }

    /** True while a transaction is open on the server. */
    get inTransaction() {
        return this.txStatus !== 'I';
    }

    /** Runs one statement and returns rows as objects. For metadata and other internal queries. */
    async query(sql, values) {
        try {
            const r = await this.raw.query({ text: sql, values, types });
            return { rows: r.rows || [], fields: r.fields, ok: { affectedRows: r.rowCount } };
        } catch (err) {
            throw withLine(err, sql);
        }
    }

    /** Table and type names of result columns not seen before, looked up on the metadata connection. */
    async resolveNames(fields) {
        const tables = [...new Set(fields.map(f => f.tableID).filter(id => id && !this.names.tables.has(id)))];
        const typeIds = [...new Set(fields.map(f => f.dataTypeID)
            .filter(id => !TYPE_OIDS[id] && !this.names.types.has(id)))];
        if ((!tables.length && !typeIds.length) || !this.metaDb) {
            return;
        }
        try {
            const db = await this.metaDb();
            if (tables.length) {
                const r = await db.query(
                    'SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name, ' +
                    "(SELECT json_object_agg(a.attnum, a.attname) FROM pg_attribute a WHERE a.attrelid = c.oid " +
                    'AND a.attnum > 0)::text AS columns ' +
                    'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = ANY($1::oid[])',
                    ['{' + tables.join(',') + '}']);
                for (const x of r.rows) {
                    this.names.tables.set(Number(x.oid), { schema: x.schema, name: x.name,
                        columns: JSON.parse(x.columns || '{}') });
                }
            }
            if (typeIds.length) {
                const r = await db.query('SELECT oid::text AS oid, typname AS name FROM pg_type ' +
                    'WHERE oid = ANY($1::oid[])', ['{' + typeIds.join(',') + '}']);
                for (const x of r.rows) {
                    this.names.types.set(Number(x.oid), x.name);
                }
            }
        } catch {
            // names are a nicety: the result shows without them
        }
    }

    /**
     * Runs one statement and streams what comes back, through a cursor: `onColumns` once when the statement returns
     * rows, then the rows in batches through `onRows` (which may return a promise; the next batch is read after it).
     * Statements without rows report through `onOk`.
     */
    async execute(sql, handlers, values) {
        const batchSize = handlers.batchSize || 1000;
        const cursor = this.raw.query(new Cursor(sql, values, { rowMode: 'array', types }));
        const read = () => new Promise((resolve, reject) => {
            cursor.read(batchSize, (err, rows, result) => (err ? reject(err) : resolve({ rows, result })));
        });
        try {
            let first = true;
            for (;;) {
                const { rows, result } = await read();
                if (first) {
                    first = false;
                    if (result.fields && result.fields.length) {
                        await this.resolveNames(result.fields);
                        handlers.onColumns(result.fields.map(f => columnInfo(f, this.names)));
                    } else {
                        if (handlers.onOk) {
                            handlers.onOk({ affectedRows: result.rowCount || 0, insertId: null, warnings: 0,
                                info: result.command || '' });
                        }
                        break;
                    }
                }
                if (!rows.length) {
                    break;
                }
                const r = handlers.onRows(rows);
                if (r && typeof r.then === 'function') {
                    await r;
                }
                if (rows.length < batchSize) {
                    break;
                }
            }
        } catch (err) {
            throw withLine(err, sql);
        } finally {
            await new Promise(resolve => cursor.close(() => resolve()));
        }
    }

    /**
     * Runs one data-changing statement. Values go as parameters of an unnamed prepared statement, never into the
     * SQL text. Resolves to `{ affectedRows, insertId }` (PostgreSQL has no insert id: null).
     */
    async change(sql, values) {
        try {
            const r = await this.raw.query({ text: sql, values: values && values.length ? values : undefined, types });
            return { affectedRows: r.rowCount || 0, insertId: null };
        } catch (err) {
            throw withLine(err, sql);
        }
    }

    close() {
        if (this.closed) {
            return Promise.resolve();
        }
        this.closed = true;
        return this.raw.end().catch(() => this.destroy());
    }

    destroy() {
        this.closed = true;
        const s = this.raw.connection && this.raw.connection.stream;
        if (s && typeof s.destroy === 'function') {
            s.destroy();
        }
    }
}

function withLine(err, sql) {
    // not `line`: pg errors already have one (the line in PostgreSQL's C source)
    if (err && err.position && err.sqlLine === undefined) {
        err.sqlLine = lineOf(sql, err.position);
    }
    return err;
}

async function rawConnect(options) {
    const raw = new pg.Client(options);
    // an error after connecting is reported through the connection's onClose; this keeps Node from throwing it
    raw.on('error', () => {});
    try {
        await raw.connect();
    } catch (err) {
        raw.end().catch(() => {});
        throw err;
    }
    return raw;
}

/**
 * Opens a connection to one database.
 * @param {object} cfg  host, port, user, password, database, connectTimeout (ms), ssl {mode, ca, cert, key},
 *                      openStream (optional: async () => duplex, e.g. an SSH channel), readOnly
 */
async function connect(cfg) {
    const base = {
        host: cfg.host,
        port: cfg.port || 5432,
        user: cfg.user,
        // always a string: without one, pg would read PGPASSWORD or ~/.pgpass
        password: cfg.password || '',
        database: cfg.database || 'postgres',
        connectionTimeoutMillis: cfg.connectTimeout || 10000,
        application_name: 'DB4Code',
        types,
    };
    const attempt = async ssl => rawConnect({
        ...base, ssl, stream: cfg.openStream ? asSocket(await cfg.openStream()) : undefined,
    });
    const ssl = sslOptions(cfg.ssl);
    let raw;
    try {
        raw = await attempt(ssl);
    } catch (err) {
        // "preferred" falls back to plain only when the server has no SSL at all
        const preferred = !cfg.ssl || !cfg.ssl.mode || cfg.ssl.mode === 'preferred';
        if (!(preferred && ssl && /does not support SSL/i.test(String(err && err.message)))) {
            throw err;
        }
        raw = await attempt(false);
    }
    const conn = new PgConnection(raw, '');
    try {
        const r = await conn.query("SELECT current_setting('server_version') AS v");
        conn.version = 'PostgreSQL ' + String(r.rows[0].v).split(' ')[0];
        if (cfg.readOnly) {
            await conn.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
        }
    } catch (err) {
        conn.destroy();
        throw err;
    }
    return conn;
}

/** Details for Test Connection: server version and the SSL cipher in use (empty when not encrypted). */
async function serverInfo(conn) {
    const r = await conn.query('SELECT cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl');
    return { version: conn.version, flavor: conn.flavor, cipher: r.rows.length ? String(r.rows[0].cipher || '') : '' };
}

function killQuery(control, pid) {
    return control.query('SELECT pg_cancel_backend($1)', [Number(pid)]);
}

/** Makes a schema the console's current one. `public` stays on the path, where extensions usually live. */
function useSchema(schema) {
    return 'SET search_path TO ' + quoteIdent(schema) + (schema === 'public' ? '' : ', public');
}

// ---------------------------------------------------------------- errors

function describeError(err) {
    if (!err) {
        return { message: 'Unknown error', line: null, cancelled: false };
    }
    if (err.severity && err.code) {
        const extra = [err.detail && `Detail: ${err.detail}`, err.hint && `Hint: ${err.hint}`].filter(Boolean);
        return {
            message: `[${err.code}] ${err.message}${extra.length ? '\n' + extra.join('\n') : ''}`,
            line: err.sqlLine || null,
            cancelled: err.code === '57014',
            authFailed: err.code === '28P01' || err.code === '28000',
            duplicateColumn: err.code === '42702',
            code: err.code,
        };
    }
    return { message: err.code ? `${err.code}: ${err.message}` : String(err.message || err), line: null,
        cancelled: false };
}

// ---------------------------------------------------------------- metadata

const RULES = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };
// system schemas go last; toast and temporary schemas are left out
const SYSTEM_SCHEMAS = "('pg_catalog', 'information_schema')";

function json(text, fallback) {
    if (text === null || text === undefined) {
        return fallback;
    }
    try {
        return JSON.parse(text);
    } catch {
        return fallback;
    }
}

async function listDatabases(db) {
    const r = await db.query('SELECT datname AS name FROM pg_database WHERE datallowconn AND NOT datistemplate ' +
        'ORDER BY datname');
    return r.rows.map(x => ({ name: String(x.name) }));
}

async function listSchemas(db) {
    const r = await db.query(`SELECT nspname AS name, nspname IN ${SYSTEM_SCHEMAS} AS system FROM pg_namespace ` +
        "WHERE nspname NOT LIKE 'pg\\_toast%' AND nspname NOT LIKE 'pg\\_temp\\_%' " +
        `ORDER BY nspname IN ${SYSTEM_SCHEMAS}, nspname`);
    // system: catalog schemas, left out where only user objects matter (Go to Object)
    return r.rows.map(x => ({ name: String(x.name), system: x.system === true || x.system === 'true' }));
}

async function listTables(db, schema) {
    const r = await db.query(
        'SELECT c.relname AS name, c.relkind AS kind, c.reltuples::bigint AS "rowEstimate", ' +
        "obj_description(c.oid, 'pg_class') AS comment FROM pg_class c " +
        'JOIN pg_namespace n ON n.oid = c.relnamespace ' +
        "WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname", [schema]);
    return r.rows.map(x => ({
        name: String(x.name),
        kind: x.kind === 'v' || x.kind === 'm' ? 'view' : 'table',
        materialized: x.kind === 'm',
        engine: { p: 'partitioned', f: 'foreign', m: 'materialized' }[x.kind] || null,
        // -1: never analyzed
        rowEstimate: x.rowEstimate == null || Number(x.rowEstimate) < 0 ? null : String(x.rowEstimate),
        comment: x.comment || '',
    }));
}

async function listColumns(db, schema) {
    const r = await db.query(
        'SELECT c.relname AS "tableName", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, ' +
        'NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS "defaultValue", ' +
        'a.attidentity AS identity, a.attgenerated AS generated, col_description(c.oid, a.attnum) AS comment, ' +
        '(SELECT CASE WHEN bool_or(i.indisprimary) THEN \'primary\' ' +
        'WHEN bool_or(i.indisunique AND i.indkey[0] = a.attnum) THEN \'unique\' ' +
        'WHEN bool_or(i.indkey[0] = a.attnum) THEN \'index\' END ' +
        'FROM pg_index i WHERE i.indrelid = c.oid AND a.attnum = ANY(i.indkey)) AS key, ' +
        '(SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e ' +
        'WHERE e.enumtypid = a.atttypid)::text AS "enumValues" ' +
        'FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace ' +
        'LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum ' +
        "WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped " +
        'ORDER BY c.relname, a.attnum', [schema]);
    return r.rows.map(x => {
        const generated = x.generated === 's';
        const identity = x.identity === 'a' ? 'always' : x.identity === 'd' ? 'by default' : '';
        const def = x.defaultValue == null ? null : String(x.defaultValue);
        return {
            table: String(x.tableName),
            name: String(x.name),
            type: String(x.type),
            nullable: x.nullable === 'true',
            defaultValue: generated ? null : def,
            key: x.key || '',
            extra: generated ? `generated always as (${def}) stored`
                : identity ? `generated ${identity} as identity` : '',
            generated,
            autoIncrement: Boolean(identity) || /^nextval\(/i.test(def || ''),
            comment: x.comment || '',
            enumValues: json(x.enumValues, null),
        };
    });
}

async function listIndexes(db, schema) {
    const r = await db.query(
        'SELECT t.relname AS "tableName", i.relname AS name, x.indisunique AS "unique", ' +
        'x.indisprimary AS "primary", am.amname AS type, x.indpred IS NOT NULL AS partial, ' +
        '(SELECT json_agg(CASE WHEN x.indkey[k - 1] = 0 ' +
        "THEN '(' || pg_get_indexdef(x.indexrelid, k, true) || ')' " +
        'ELSE pg_get_indexdef(x.indexrelid, k, true) END ORDER BY k) ' +
        'FROM generate_series(1, x.indnkeyatts) k)::text AS columns ' +
        'FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid ' +
        'JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_am am ON am.oid = i.relam ' +
        'WHERE n.nspname = $1 ORDER BY t.relname, i.relname', [schema]);
    return r.rows.map(x => ({
        table: String(x.tableName),
        name: String(x.name),
        unique: x.unique === 'true',
        primary: x.primary === 'true',
        partial: x.partial === 'true',
        type: x.type || '',
        // a column name comes back quoted when it needs quotes
        columns: json(x.columns, []).map(c => (/^".*"$/.test(c) ? unquoteIdent(c) : c)),
    }));
}

async function listForeignKeys(db, schema) {
    const r = await db.query(
        'SELECT t.relname AS "tableName", c.conname AS name, rn.nspname AS "refSchema", rt.relname AS "refTable", ' +
        '(SELECT json_agg(a.attname ORDER BY k.i) FROM unnest(c.conkey) WITH ORDINALITY k(n, i) ' +
        'JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n)::text AS columns, ' +
        '(SELECT json_agg(a.attname ORDER BY k.i) FROM unnest(c.confkey) WITH ORDINALITY k(n, i) ' +
        'JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n)::text AS "refColumns", ' +
        'c.confupdtype AS "onUpdate", c.confdeltype AS "onDelete" ' +
        'FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace ' +
        'JOIN pg_class rt ON rt.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rt.relnamespace ' +
        "WHERE c.contype = 'f' AND n.nspname = $1 ORDER BY t.relname, c.conname", [schema]);
    return r.rows.map(x => ({
        table: String(x.tableName),
        name: String(x.name),
        columns: json(x.columns, []),
        refSchema: String(x.refSchema),
        refTable: String(x.refTable),
        refColumns: json(x.refColumns, []),
        onUpdate: RULES[x.onUpdate] || '',
        onDelete: RULES[x.onDelete] || '',
    }));
}

async function listRoutines(db, schema) {
    // functions that belong to an extension (pgcrypto, PostGIS, …) are left out
    const r = await db.query(
        'SELECT p.proname AS name, p.prokind AS kind, pg_get_function_result(p.oid) AS returns, ' +
        "pg_get_function_identity_arguments(p.oid) AS args, obj_description(p.oid, 'pg_proc') AS comment " +
        'FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace ' +
        "WHERE n.nspname = $1 AND p.prokind IN ('f', 'p', 'w') AND NOT EXISTS (SELECT 1 FROM pg_depend d " +
        "WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') " +
        'ORDER BY p.proname, args', [schema]);
    return r.rows.map(x => ({
        name: String(x.name),
        kind: x.kind === 'p' ? 'procedure' : 'function',
        returns: x.kind === 'p' ? null : x.returns || null,
        args: x.args || '',
        comment: x.comment || '',
    }));
}

async function listTriggers(db, schema) {
    const r = await db.query(
        'SELECT tg.tgname AS name, c.relname AS "tableName", ' +
        "CASE WHEN tg.tgtype & 2 = 2 THEN 'BEFORE' WHEN tg.tgtype & 64 = 64 THEN 'INSTEAD OF' ELSE 'AFTER' END " +
        "AS timing, concat_ws(' OR ', CASE WHEN tg.tgtype & 4 = 4 THEN 'INSERT' END, " +
        "CASE WHEN tg.tgtype & 16 = 16 THEN 'UPDATE' END, CASE WHEN tg.tgtype & 8 = 8 THEN 'DELETE' END, " +
        "CASE WHEN tg.tgtype & 32 = 32 THEN 'TRUNCATE' END) AS event " +
        'FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace ' +
        'WHERE n.nspname = $1 AND NOT tg.tgisinternal ORDER BY c.relname, tg.tgname', [schema]);
    return r.rows.map(x => ({ name: String(x.name), table: String(x.tableName), timing: x.timing, event: x.event }));
}

async function listSequences(db, schema) {
    const r = await db.query(
        'SELECT c.relname AS name, format_type(s.seqtypid, NULL) AS type, ' +
        "obj_description(c.oid, 'pg_class') AS comment, " +
        '(SELECT t.relname || \'.\' || a.attname FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid ' +
        'JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid ' +
        "WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i') LIMIT 1) AS owner " +
        'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_sequence s ON s.seqrelid = c.oid ' +
        "WHERE n.nspname = $1 AND c.relkind = 'S' ORDER BY c.relname", [schema]);
    return r.rows.map(x => ({ name: String(x.name), type: x.type || '', owner: x.owner || null,
        comment: x.comment || '' }));
}

async function listEvents() {
    return [];
}

/** One row of a query that must find its object, with a clear error when it does not. */
async function one(db, sql, values, what) {
    const r = await db.query(sql, values);
    if (!r.rows.length) {
        throw new Error(`${what} was not found.`);
    }
    return r.rows[0];
}

/**
 * DDL of an object. Tables are put together from the catalog (pg-ddl.js); the rest comes from the server's own
 * pg_get_*def functions.
 * @param {object} [extra]  from the explorer node: `table` of a trigger, `materialized` of a view
 */
async function showCreate(db, kind, schema, name, extra = {}) {
    const what = `${schema}.${name}`;
    if (kind === 'table') {
        return ddl.tableDdl(db, schema, name);
    }
    if (kind === 'view') {
        const x = await one(db, 'SELECT c.relkind AS kind, pg_get_viewdef(c.oid, true) AS def, ' +
            "obj_description(c.oid, 'pg_class') AS comment FROM pg_class c " +
            'WHERE c.oid = to_regclass($1)', [qualify(schema, name)], what);
        const mat = x.kind === 'm';
        const head = mat ? `CREATE MATERIALIZED VIEW ${qualify(schema, name)} AS\n`
            : `CREATE OR REPLACE VIEW ${qualify(schema, name)} AS\n`;
        let out = head + String(x.def).trimEnd().replace(/;$/, '') + (mat ? '\nWITH DATA;' : ';');
        if (x.comment) {
            out += `\n\nCOMMENT ON ${mat ? 'MATERIALIZED VIEW' : 'VIEW'} ${qualify(schema, name)} IS ` +
                `${quoteString(x.comment)};`;
        }
        return out;
    }
    if (kind === 'function' || kind === 'procedure') {
        // the arguments as listRoutines gave them, names included (to_regprocedure would not take those)
        const at = name.indexOf('(');
        const x = await one(db, 'SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p ' +
            'JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2 ' +
            'AND ($3::text IS NULL OR pg_get_function_identity_arguments(p.oid) = $3) LIMIT 1',
        [schema, at < 0 ? name : name.slice(0, at), at < 0 ? null : name.slice(at + 1, -1)], what);
        if (x.def == null) {
            throw new Error(`${what} was not found.`);
        }
        return String(x.def).trimEnd() + ';';
    }
    if (kind === 'trigger') {
        const x = await one(db, 'SELECT pg_get_triggerdef(tg.oid, true) AS def FROM pg_trigger tg ' +
            'JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace ' +
            'WHERE n.nspname = $1 AND tg.tgname = $2 AND ($3::text IS NULL OR c.relname = $3) LIMIT 1',
        [schema, name, extra.table || null], what);
        return String(x.def) + ';';
    }
    if (kind === 'sequence') {
        const x = await one(db, 'SELECT format_type(s.seqtypid, NULL) AS type, s.seqstart AS start, ' +
            's.seqincrement AS inc, s.seqmin AS min, s.seqmax AS max, s.seqcache AS cache, s.seqcycle AS cycle ' +
            'FROM pg_sequence s WHERE s.seqrelid = to_regclass($1)', [qualify(schema, name)], what);
        return `CREATE SEQUENCE ${qualify(schema, name)}\n    AS ${x.type}\n    START WITH ${x.start}\n` +
            `    INCREMENT BY ${x.inc}\n    MINVALUE ${x.min}\n    MAXVALUE ${x.max}\n    CACHE ${x.cache}` +
            `${x.cycle === 'true' ? '\n    CYCLE' : ''};`;
    }
    throw new Error(`No DDL for ${kind}`);
}

// ---------------------------------------------------------------- statements

const shared = common.statements({
    lex,
    notPlain: new Set(['INTO', 'FOR']),
    // a data-modifying CTE cannot be wrapped as a subquery, and must not run again for a page
    notPlainAnywhere: new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']),
    limitWords: new Set(['LIMIT', 'FETCH', 'OFFSET']),
});
const { isPlainSelect, limitClause, pageQuery, statementKind, isDmlWithoutWhere } = shared;

const READ_FIRST = new Set(['SELECT', 'SHOW', 'EXPLAIN', 'VALUES', 'TABLE', 'FETCH', 'MOVE', 'CLOSE', 'RESET',
    'BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE', 'LISTEN', 'UNLISTEN']);
const WRITE_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

/** True when a statement cannot change data or schema (as far as its text shows). */
function isReadOnlyStatement(tokens) {
    const sig = significant(tokens);
    let i = 0;
    while (sig[i] && sig[i].text === '(') {
        i++;
    }
    const first = sig[i];
    if (!first || first.type !== 'word') {
        return false;
    }
    const w = first.upper;
    const has = word => sig.some(t => t.type === 'word' && t.upper === word);
    if (w === 'SET') {
        // switching the session back to read-write would undo a read-only connection
        const text = sig.map(t => t.upper || t.text.toLowerCase()).join(' ');
        return !/READ WRITE/.test(text) && !/(DEFAULT_)?TRANSACTION_READ_ONLY/i.test(text) && !has('ROLE') &&
            !has('AUTHORIZATION');
    }
    if (w === 'EXPLAIN') {
        // EXPLAIN ANALYZE runs the statement
        return !has('ANALYZE') || !sig.some(t => t.type === 'word' && WRITE_WORDS.has(t.upper));
    }
    if (w === 'WITH' || READ_FIRST.has(w)) {
        for (let j = i; j < sig.length; j++) {
            const t = sig[j];
            if (t.type !== 'word') {
                continue;
            }
            if (WRITE_WORDS.has(t.upper) && w === 'WITH') {
                return false;
            }
            // SELECT … INTO creates a table
            if (t.upper === 'INTO' && (w === 'SELECT' || w === 'WITH')) {
                return false;
            }
            if (t.upper === 'FOR' && sig[j + 1] && sig[j + 1].type === 'word' &&
                ['UPDATE', 'SHARE', 'NO', 'KEY'].includes(sig[j + 1].upper)) {
                return false;
            }
        }
        return true;
    }
    return false;
}

/**
 * What a statement does to the transaction: 'begin', 'end', or null. PostgreSQL DDL is transactional, so nothing
 * commits implicitly.
 */
function transactionEffect(tokens) {
    const w = significant(tokens).filter(t => t.text !== ';').map(t => (t.type === 'word' ? t.upper : t.text));
    if (!w.length) {
        return null;
    }
    if ((w[0] === 'START' && w[1] === 'TRANSACTION') || w[0] === 'BEGIN') {
        return 'begin';
    }
    if (['COMMIT', 'END', 'ABORT'].includes(w[0]) && w[1] !== 'PREPARED') {
        return 'end';
    }
    if (w[0] === 'ROLLBACK' && !w.includes('TO') && w[1] !== 'PREPARED') {
        return 'end';
    }
    return null;
}

/**
 * PostgreSQL has no autocommit switch: in manual mode the session opens a transaction (beginStatement) before a
 * statement whenever none is open.
 */
function setAutocommit() {
    return null;
}

function beginStatement() {
    return 'BEGIN';
}

function commitStatement() {
    return 'COMMIT';
}

function rollbackStatement() {
    return 'ROLLBACK';
}

/** First schema of `SET search_path TO …` / `SET SCHEMA '…'`, so the console stays on it. */
function parseUse(tokens) {
    const sig = significant(tokens);
    if (!sig.length || sig[0].upper !== 'SET') {
        return null;
    }
    let i = 1;
    if (sig[i] && sig[i].upper === 'SESSION') {
        i++;
    }
    if (!sig[i]) {
        return null;
    }
    if (sig[i].upper === 'SCHEMA' && sig[i + 1] && sig[i + 1].type === 'string') {
        return sig[i + 1].text.slice(1, -1).replace(/''/g, "'");
    }
    if (sig[i].upper !== 'SEARCH_PATH' || !sig[i + 1] || !(sig[i + 1].upper === 'TO' || sig[i + 1].text === '=')) {
        return null;
    }
    const v = sig[i + 2];
    if (!v || v.upper === 'DEFAULT') {
        return null;
    }
    if (v.type === 'string') {
        return v.text.slice(1, -1).replace(/''/g, "'");
    }
    return v.type === 'word' || v.type === 'ident' ? unquoteIdent(v.text) : null;
}

function explain(sql) {
    return 'EXPLAIN ' + sql;
}

/** EXPLAIN whose single value is the plan as JSON, for the visual plan. */
function explainPlan(sql) {
    return 'EXPLAIN (FORMAT JSON) ' + sql;
}

function selectFrom(schema, table, columns) {
    const cols = columns && columns.length ? columns.map(c => quoteIdent(c)).join(', ') : '*';
    return `SELECT ${cols}\nFROM ${qualify(schema, table)}`;
}

// ---------------------------------------------------------------- editing table data

const INT_RANGE = {
    smallint: [-(1n << 15n), (1n << 15n) - 1n],
    integer: [-(1n << 31n), (1n << 31n) - 1n],
    bigint: [-(1n << 63n), (1n << 63n) - 1n],
};
const DATE_RE = /^\d{4,}-\d{2}-\d{2}( BC)?$/;
const TIMESTAMP_RE = /^\d{4,}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?)?([+-]\d{2}(:?\d{2})?|Z)?( BC)?$/;
const TIME_RE = /^\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?([+-]\d{2}(:?\d{2})?)?$/;
const UUID_RE = /^\{?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\}?$/i;
const BOOL_RE = /^(t|true|f|false|y|yes|n|no|on|off|1|0)$/i;

/** `{ base, args, array }` of a format_type() name such as `character varying(20)` or `numeric(10,2)[]`. */
function parseColumnType(type) {
    let t = String(type || '').trim();
    const array = t.endsWith('[]');
    if (array) {
        t = t.replace(/(\[\])+$/, '');
    }
    const m = /^([^(]*?)\s*(?:\(([^)]*)\))?\s*(with(?:out)? time zone)?$/i.exec(t);
    if (!m) {
        return { base: t.toLowerCase(), args: '', array };
    }
    const base = (m[1] + (m[3] ? ' ' + m[3] : '')).toLowerCase().replace(/^"(.*)"$/, '$1');
    return { base, args: m[2] || '', array };
}

/** Members of an enum column (from listColumns), or null. Booleans offer true / false. */
function enumValues(col) {
    if (!col || typeof col !== 'object') {
        return null;
    }
    if (Array.isArray(col.enumValues)) {
        return col.enumValues;
    }
    const { base, array } = parseColumnType(col.type);
    return base === 'boolean' && !array ? ['true', 'false'] : null;
}

/**
 * How the table editor may edit a column: 'text', 'json', 'enum', 'bytes' (loaded from a file), or 'none'
 * (generated columns).
 */
function editKind(col) {
    if (col.generated) {
        return 'none';
    }
    const { base, array } = parseColumnType(col.type);
    if (array) {
        return 'text';
    }
    if (base === 'bytea') {
        return 'bytes';
    }
    if (base === 'json' || base === 'jsonb') {
        return 'json';
    }
    if (enumValues(col)) {
        return 'enum';
    }
    return 'text';
}

/**
 * Why `text` cannot go into the column, or null when it can (as far as the client can tell; the server has the
 * last word). Numbers are checked as text, never through a JavaScript number.
 */
function checkValue(col, text) {
    const { base, args, array } = parseColumnType(col.type);
    const s = text.trim();
    if (array) {
        return null;
    }
    if (INT_RANGE[base]) {
        if (!/^[+-]?\d+$/.test(s)) {
            return 'Not a whole number.';
        }
        const v = BigInt(s);
        const [min, max] = INT_RANGE[base];
        return v < min || v > max ? `Out of range for ${col.type} (${min} … ${max}).` : null;
    }
    if (base === 'numeric') {
        if (/^[+-]?(nan|infinity)$/i.test(s)) {
            return null;
        }
        const m = /^[+-]?(\d*)(?:\.(\d*))?([eE][+-]?\d+)?$/.exec(s);
        if (!m || (!m[1] && !m[2])) {
            return 'Not a decimal number.';
        }
        const [p, sc] = args.split(',').map(x => Number(x.trim()));
        if (!m[3] && Number.isInteger(p)) {
            const scale = Number.isInteger(sc) ? sc : 0;
            if (m[1].replace(/^0+/, '').length > p - scale) {
                return `Too many digits before the decimal point for ${col.type}.`;
            }
        }
        return null;
    }
    if (base === 'real' || base === 'double precision') {
        return /^[+-]?((\d+\.?\d*|\.\d+)([eE][+-]?\d+)?|nan|infinity|inf)$/i.test(s) ? null : 'Not a number.';
    }
    if (base === 'boolean') {
        return BOOL_RE.test(s) ? null : 'Not a boolean (true or false).';
    }
    if (base === 'date') {
        return DATE_RE.test(s) || /^[+-]?infinity$/i.test(s) ? null : 'Not a date (YYYY-MM-DD).';
    }
    if (base.startsWith('timestamp')) {
        return TIMESTAMP_RE.test(s) || /^[+-]?infinity$/i.test(s) ? null
            : 'Not a date and time (YYYY-MM-DD hh:mm:ss).';
    }
    if (base.startsWith('time')) {
        return TIME_RE.test(s) ? null : 'Not a time (hh:mm:ss).';
    }
    if (base === 'uuid') {
        return UUID_RE.test(s) ? null : 'Not a UUID.';
    }
    if (base === 'json' || base === 'jsonb') {
        try {
            JSON.parse(text);
            return null;
        } catch (err) {
            return `Not valid JSON: ${err.message}`;
        }
    }
    const members = enumValues(col);
    if (members && base !== 'boolean') {
        return members.includes(text) ? null : `Not one of ${members.join(', ')}.`;
    }
    if (base === 'character varying' || base === 'character' || base === 'varchar' || base === 'char') {
        const n = Number(args);
        return Number.isInteger(n) && [...text].length > n ? `Longer than ${n} characters.` : null;
    }
    return null;
}

/** Value handed to the driver for text typed into a column: the text itself. */
function paramValue(col, text) {
    return text;
}

function placeholders(from, n) {
    return Array.from({ length: n }, (_, i) => '$' + (from + i)).join(', ');
}

function keyCondition(key, from) {
    return key.map((k, i) => quoteIdent(k.column) + ' = $' + (from + i)).join(' AND ');
}

/**
 * Parameterized statements for the table editor. `set` items with `isDefault` become `= DEFAULT` (UPDATE) or are
 * left out (INSERT). Values are strings, null or Buffers and never become part of the SQL text.
 */
function insertRow(schema, table, set) {
    const cols = set.filter(s => !s.isDefault);
    if (!cols.length) {
        return { sql: `INSERT INTO ${qualify(schema, table)} DEFAULT VALUES`, values: [] };
    }
    return {
        sql: `INSERT INTO ${qualify(schema, table)} (${cols.map(s => quoteIdent(s.column)).join(', ')}) ` +
            `VALUES (${placeholders(1, cols.length)})`,
        values: cols.map(s => s.value),
    };
}

function updateRow(schema, table, set, key) {
    let n = 0;
    const parts = set.map(s => quoteIdent(s.column) + (s.isDefault ? ' = DEFAULT' : ' = $' + ++n));
    return {
        sql: `UPDATE ${qualify(schema, table)} SET ${parts.join(', ')} WHERE ${keyCondition(key, n + 1)}`,
        values: [...set.filter(s => !s.isDefault).map(s => s.value), ...key.map(k => k.value)],
    };
}

function deleteRow(schema, table, key) {
    return {
        sql: `DELETE FROM ${qualify(schema, table)} WHERE ${keyCondition(key, 1)}`,
        values: key.map(k => k.value),
    };
}

/** INSERT with literal values, for "Copy As SQL INSERTs"; `target` is a quoted (qualified) table name. */
function insertLiteral(target, columns, literals) {
    return `INSERT INTO ${target} (${columns.map(quoteIdent).join(', ')}) VALUES (${literals.join(', ')})`;
}

/** One INSERT with several rows of literal values (exports and dumps). */
function insertLiteralRows(target, columns, rows) {
    return `INSERT INTO ${target} (${columns.map(quoteIdent).join(', ')}) VALUES\n` +
        rows.map(r => '(' + r.join(', ') + ')').join(',\n');
}

/** A parameterized INSERT of `rowCount` rows (CSV import). */
function insertRowsSql(schema, table, columns, rowCount) {
    const k = columns.length;
    const rows = Array.from({ length: rowCount }, (_, r) => '(' + placeholders(r * k + 1, k) + ')');
    return `INSERT INTO ${qualify(schema, table)} (${columns.map(quoteIdent).join(', ')}) VALUES ` + rows.join(', ');
}

/** Most parameters one statement may have (the protocol counts them in 16 bits). */
const MAX_PARAMS = 65535;

const PREVIEW_HEX_BYTES = 64;

/** A statement with its values written in, for reading only (the statement runs with parameters). */
function previewSql(sql, values) {
    return tokenize(sql, lex).map(t => {
        if (t.type !== 'param' || !/^\$\d+$/.test(t.text)) {
            return t.text;
        }
        const v = values[Number(t.text.slice(1)) - 1];
        if (v === null || v === undefined) {
            return 'NULL';
        }
        if (Buffer.isBuffer(v)) {
            return v.length > PREVIEW_HEX_BYTES
                ? `'\\x${v.subarray(0, PREVIEW_HEX_BYTES).toString('hex')}…' /* ${v.length} bytes */`
                : `'\\x${v.toString('hex')}'`;
        }
        return quoteString(v);
    }).join('');
}

// ---------------------------------------------------------------- formatting and names

/**
 * One statement formatted with sql-formatter. Throws when sql-formatter cannot parse it.
 * @param {string} sql
 * @param {{keywordCase?: string, tabWidth?: number, useTabs?: boolean}} o
 */
function formatStatement(sql, o = {}) {
    return sqlFormatter.format(sql, {
        language: 'postgresql',
        keywordCase: ['upper', 'lower', 'preserve'].includes(o.keywordCase) ? o.keywordCase : 'upper',
        tabWidth: o.tabWidth || 4,
        useTabs: Boolean(o.useTabs),
        paramTypes: { positional: true, numbered: ['$'], named: [':'] },
    });
}

/** Function and procedure bodies keep their own layout. */
function keepFormatting(sql) {
    const sig = significant(tokenize(sql, lex)).filter(t => t.type === 'word').slice(0, 5).map(t => t.upper);
    if (sig[0] === 'DO') {
        return true;
    }
    return sig[0] === 'CREATE' && sig.some(w => ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'RULE'].includes(w));
}

// ---------------------------------------------------------------- vocabulary

// reserved words (they need quotes as names); the completion list below is wider
const reserved = `ALL ANALYSE ANALYZE AND ANY ARRAY AS ASC ASYMMETRIC AUTHORIZATION BINARY BOTH CASE CAST CHECK COLLATE
COLLATION COLUMN CONCURRENTLY CONSTRAINT CREATE CROSS CURRENT_CATALOG CURRENT_DATE CURRENT_ROLE CURRENT_SCHEMA
CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER DEFAULT DEFERRABLE DESC DISTINCT DO ELSE END EXCEPT FALSE FETCH FOR
FOREIGN FREEZE FROM FULL GRANT GROUP HAVING ILIKE IN INITIALLY INNER INTERSECT INTO IS ISNULL JOIN LATERAL LEADING
LEFT LIKE LIMIT LOCALTIME LOCALTIMESTAMP NATURAL NOT NOTNULL NULL OFFSET ON ONLY OR ORDER OUTER OVERLAPS PLACING
PRIMARY REFERENCES RETURNING RIGHT SELECT SESSION_USER SIMILAR SOME SYMMETRIC SYSTEM_USER TABLE TABLESAMPLE THEN TO
TRAILING TRUE UNION UNIQUE USER USING VARIADIC VERBOSE WHEN WHERE WINDOW WITH`.split(/\s+/);

const keywords = [...new Set([...reserved, ...`ABORT ADD ALTER BEGIN BETWEEN BIGINT BOOLEAN BY CALL CASCADE COMMENT
COMMIT CONFLICT COPY CURSOR DATABASE DECLARE DELETE DOMAIN DROP ENUM EXECUTE EXISTS EXPLAIN EXTENSION FILTER FIRST
FUNCTION GENERATED IDENTITY IF INDEX INHERITS INSERT INTEGER INTERVAL JSONB KEY LANGUAGE LAST LOCK MATERIALIZED MERGE
NOTHING NULLS OVER OWNER PARTITION PROCEDURE RECURSIVE REFRESH RENAME REPLACE RESTRICT RETURNS REVOKE ROLE ROLLBACK ROW
ROWS SAVEPOINT SCHEMA SEQUENCE SET SHOW TEMPORARY TEXT TRANSACTION TRIGGER TRUNCATE TYPE UNLOGGED UPDATE VACUUM
VALUES VARCHAR VIEW WITHIN`.split(/\s+/)])].sort();

const functions = `ABS AGE ARRAY_AGG ARRAY_APPEND ARRAY_LENGTH ARRAY_POSITION ARRAY_REMOVE ARRAY_TO_STRING AVG BOOL_AND
BOOL_OR BTRIM CARDINALITY CEIL CHAR_LENGTH CLOCK_TIMESTAMP COALESCE COL_DESCRIPTION CONCAT CONCAT_WS COUNT
CURRENT_DATABASE
CURRENT_SETTING CURRVAL DATE_PART DATE_TRUNC DECODE DENSE_RANK ENCODE EVERY EXP EXTRACT FIRST_VALUE FLOOR FORMAT
FORMAT_TYPE GEN_RANDOM_UUID GENERATE_SERIES GREATEST INITCAP JSON_AGG JSON_ARRAY_ELEMENTS JSON_BUILD_OBJECT
JSON_OBJECT_AGG JSONB_AGG JSONB_ARRAY_ELEMENTS JSONB_BUILD_OBJECT JSONB_EACH JSONB_INSERT JSONB_OBJECT_AGG
JSONB_OBJECT_KEYS JSONB_PATH_QUERY JSONB_PRETTY JSONB_SET JSONB_STRIP_NULLS JSONB_TYPEOF LAG LAST_VALUE LEAD LEAST
LEFT LENGTH LN LOG LOWER LPAD LTRIM MAKE_DATE MAKE_INTERVAL MAKE_TIMESTAMP MAX MD5 MIN MOD NEXTVAL NOW NTH_VALUE NTILE
NULLIF OBJ_DESCRIPTION PERCENTILE_CONT PERCENTILE_DISC PG_BACKEND_PID PG_CANCEL_BACKEND PG_RELATION_SIZE
PG_SIZE_PRETTY PG_SLEEP PG_TERMINATE_BACKEND PG_TOTAL_RELATION_SIZE PI POSITION POWER QUOTE_IDENT QUOTE_LITERAL
QUOTE_NULLABLE RANDOM RANK REGEXP_MATCH REGEXP_MATCHES REGEXP_REPLACE REGEXP_SPLIT_TO_ARRAY REGEXP_SPLIT_TO_TABLE
REPEAT REPLACE REVERSE RIGHT ROUND ROW_NUMBER ROW_TO_JSON RPAD RTRIM SETVAL SIGN SPLIT_PART SQRT STARTS_WITH
STATEMENT_TIMESTAMP STRING_AGG STRING_TO_ARRAY STRPOS SUBSTR SUBSTRING SUM TO_CHAR TO_DATE TO_JSON TO_JSONB TO_NUMBER
TO_TIMESTAMP TRANSLATE TRIM TRUNC UNNEST UPPER VERSION WIDTH_BUCKET`.split(/\s+/);

// unquoted names fold to lower case, so a name with capitals needs quotes
const { identNeedsQuote, writeIdent } = common.names({
    quoteIdent, keywords: () => reserved, plain: /^[a-z_][a-z0-9_$]*$/,
});
const generate = common.templates({ quoteIdent, qualify, sqlLiteral });

const ddl = require('./pg-ddl')({ quoteIdent, quoteString, qualify, writeIdent, routineRef });
const dumps = require('./pg-dump')({ quoteIdent, quoteString, qualify, lex });

module.exports = {
    ...ddl,
    ...generate,
    ...dumps,
    id: 'postgres',
    label: 'PostgreSQL',
    defaultPort: 5432,
    defaultDatabase: 'postgres',
    // connection → database → schema; MySQL has no database level
    hasDatabases: true,
    schemaFolders: ['tables', 'views', 'routines', 'triggers', 'sequences'],
    lex,
    quoteIdent,
    quoteString,
    sqlLiteral,
    qualify,
    unquoteIdent,
    routineRef,
    typeMapping,
    columnInfo,
    connect,
    serverInfo,
    killQuery,
    useSchema,
    describeError,
    listDatabases,
    listSchemas,
    listTables,
    listColumns,
    listIndexes,
    listForeignKeys,
    listRoutines,
    listTriggers,
    listSequences,
    listEvents,
    showCreate,
    isReadOnlyStatement,
    isDmlWithoutWhere,
    statementKind,
    parseUse,
    transactionEffect,
    setAutocommit,
    beginStatement,
    commitStatement,
    rollbackStatement,
    limitClause,
    isPlainSelect,
    pageQuery,
    explain,
    explainPlan,
    parsePlan: parsePgPlan,
    selectFrom,
    editKind,
    enumValues,
    checkValue,
    paramValue,
    insertRow,
    insertLiteral,
    insertLiteralRows,
    insertRowsSql,
    maxParams: MAX_PARAMS,
    updateRow,
    deleteRow,
    previewSql,
    formatStatement,
    keepFormatting,
    identNeedsQuote,
    writeIdent,
    keywords,
    functions,
    // exported for tests
    sslOptions,
    parseColumnType,
    PgConnection,
};
