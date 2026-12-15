'use strict';
// MySQL / MariaDB dialect. The only place that knows MySQL SQL, identifier quoting, information_schema and mysql2.
// MySQL and MariaDB share this file and differ only by `flavor`, read from SELECT VERSION() after connecting.

const fs = require('fs');
const net = require('net');
const mysql = require('mysql2');
const sqlFormatter = require('sql-formatter');
const { tokenize, significant } = require('../tokenizer');

const Q = '`'; // backtick, spelled out so code outside this file can be checked for stray quoting

const lex = {
    stringQuotes: ["'", '"'],
    identQuotes: [Q],
    hashComments: true,
    dashCommentNeedsSpace: true,
    backslashEscapes: true,
    delimiterCommand: true,
    executableComments: true,
};

function quoteIdent(name) {
    return Q + String(name).split(Q).join(Q + Q) + Q;
}

function quoteString(s) {
    return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\0/g, '\\0') + "'";
}

/**
 * SQL literal for a result cell: NULL, X'…' for bytes, digits as they are for numeric columns, else a string.
 * @param {string|null|{hex: string}} cell
 * @param {boolean} numeric
 */
function sqlLiteral(cell, numeric) {
    if (cell === null || cell === undefined) {
        return 'NULL';
    }
    if (typeof cell === 'object') {
        return "X'" + cell.hex + "'";
    }
    if (numeric && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(cell)) {
        return cell;
    }
    return quoteString(cell);
}

function qualify(schema, name) {
    return schema ? quoteIdent(schema) + '.' + quoteIdent(name) : quoteIdent(name);
}

/** Text of an identifier token without its quotes, or the bare word. */
function unquoteIdent(text) {
    if (text.startsWith(Q) && text.endsWith(Q) && text.length >= 2) {
        return text.slice(1, -1).split(Q + Q).join(Q);
    }
    return text;
}

// ---------------------------------------------------------------- types

const TYPE_NAMES = {};
for (const [k, v] of Object.entries(mysql.Types)) {
    if (typeof v === 'number') {
        TYPE_NAMES[v] = k;
    }
}
const NUMERIC = new Set(['DECIMAL', 'NEWDECIMAL', 'TINY', 'SHORT', 'LONG', 'INT24', 'LONGLONG', 'FLOAT', 'DOUBLE',
    'YEAR']);
const STRINGISH = new Set(['VARCHAR', 'VAR_STRING', 'STRING', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'BLOB']);
const BINARY_CHARSET = 63;
const FLAG_NOT_NULL = 1;
const FLAG_PRI_KEY = 2;
const FLAG_UNIQUE_KEY = 4;
const FLAG_AUTO_INCREMENT = 512;

const typeMapping = {
    /** Display name of a driver column type code. */
    name: code => TYPE_NAMES[code] || String(code),
    isNumeric: code => NUMERIC.has(TYPE_NAMES[code]),
};

// Every number stays a string (exact BIGINT/DECIMAL, no float re-rounding), JSON stays text, BIT and spatial values
// stay bytes. Dates are strings already through `dateStrings`.
function typeCast(field, next) {
    if (NUMERIC.has(field.type)) {
        return field.string();
    }
    // MariaDB sends JSON as LONGTEXT and marks it only in the extended metadata
    if (field.type === 'JSON' || field.extendedFormat === 'json') {
        return field.string('utf8');
    }
    if (field.type === 'BIT' || field.type === 'GEOMETRY') {
        return field.buffer();
    }
    return next();
}

function columnInfo(f) {
    const type = TYPE_NAMES[f.columnType] || String(f.columnType);
    return {
        name: f.name,
        type,
        numeric: NUMERIC.has(type),
        binary: (STRINGISH.has(type) && f.characterSet === BINARY_CHARSET) || type === 'BIT' || type === 'GEOMETRY',
        schema: f.schema || null,
        table: f.orgTable || null,
        column: f.orgName || null,
        notNull: Boolean(f.flags & FLAG_NOT_NULL),
        primaryKey: Boolean(f.flags & FLAG_PRI_KEY),
        uniqueKey: Boolean(f.flags & FLAG_UNIQUE_KEY),
        autoIncrement: Boolean(f.flags & FLAG_AUTO_INCREMENT),
    };
}

// ---------------------------------------------------------------- driver

function readOptional(file) {
    return file ? fs.readFileSync(file) : undefined;
}

/** mysql2 `ssl` option for an SSL mode, or undefined for none. */
function sslOptions(ssl) {
    const mode = (ssl && ssl.mode) || 'preferred';
    if (mode === 'disabled') {
        return undefined;
    }
    const files = {
        ca: readOptional(ssl && ssl.ca), cert: readOptional(ssl && ssl.cert), key: readOptional(ssl && ssl.key),
    };
    for (const k of Object.keys(files)) {
        if (files[k] === undefined) {
            delete files[k];
        }
    }
    // mysql2 ignores checkServerIdentity; it checks the host name only with verifyIdentity, and only when the host is
    // a name, so connect() refuses verify-full with an IP address
    if (mode === 'verify-ca') {
        return { ...files, rejectUnauthorized: true, verifyIdentity: false };
    }
    if (mode === 'verify-full') {
        return { ...files, rejectUnauthorized: true, verifyIdentity: true };
    }
    return { ...files, rejectUnauthorized: false };
}

function rawConnect(options) {
    return new Promise((resolve, reject) => {
        const raw = mysql.createConnection(options);
        raw.connect(err => (err ? reject(err) : resolve(raw)));
    });
}

class MysqlConnection {
    constructor(raw, version) {
        this.raw = raw;
        this.threadId = raw.threadId;
        this.version = version;
        this.flavor = /mariadb/i.test(version) ? 'mariadb' : 'mysql';
        this.closed = false;
        this.onClose = null;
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
    }

    /** Runs one statement and returns rows as objects. For metadata and other internal queries. */
    query(sql, values) {
        return new Promise((resolve, reject) => {
            this.raw.query({ sql, values, typeCast }, (err, rows, fields) => {
                if (err) {
                    reject(err);
                } else {
                    resolve({ rows: Array.isArray(rows) ? rows : [], fields, ok: Array.isArray(rows) ? null : rows });
                }
            });
        });
    }

    /**
     * Runs one statement and streams what comes back. A statement can return several result sets (CALL), each
     * reported with `onColumns`, then its rows in batches through `onRows`. Statements without a result set report
     * through `onOk`.
     */
    execute(sql, handlers, values) {
        const batchSize = handlers.batchSize || 1000;
        return new Promise((resolve, reject) => {
            let batch = [];
            let hasFields = false;
            // onRows may return a promise (an export waiting for its file): the connection pauses until then
            let waiting = 0;
            const flush = () => {
                if (batch.length) {
                    const b = batch;
                    batch = [];
                    const r = handlers.onRows(b);
                    if (r && typeof r.then === 'function') {
                        if (waiting++ === 0) {
                            this.raw.pause();
                        }
                        r.then(() => {
                            if (--waiting === 0) {
                                this.raw.resume();
                            }
                        }, err => {
                            this.raw.resume();
                            q.emit('error', err);
                        });
                    }
                }
            };
            const q = this.raw.query({ sql, values, rowsAsArray: true, typeCast });
            q.on('fields', fields => {
                flush();
                hasFields = Boolean(fields);
                if (fields) {
                    handlers.onColumns(fields.map(columnInfo));
                }
            });
            q.on('result', row => {
                if (hasFields) {
                    batch.push(row);
                    if (batch.length >= batchSize) {
                        flush();
                    }
                } else if (handlers.onOk) {
                    handlers.onOk({
                        affectedRows: row.affectedRows,
                        insertId: row.insertId != null ? String(row.insertId) : null,
                        warnings: row.warningStatus || 0,
                        info: row.info || '',
                    });
                }
            });
            q.on('error', err => {
                flush();
                reject(err);
            });
            q.on('end', () => {
                flush();
                resolve();
            });
        });
    }

    /**
     * Runs one data-changing statement. With values it is a server-side prepared statement (released afterwards), so
     * values never become part of the SQL text. Resolves to `{ affectedRows, insertId }`.
     */
    change(sql, values) {
        return new Promise((resolve, reject) => {
            const done = (err, res) => {
                if (values && values.length) {
                    try {
                        this.raw.unprepare(sql);
                    } catch {
                        // the connection is gone; nothing to release
                    }
                }
                if (err) {
                    reject(err);
                } else {
                    resolve({
                        affectedRows: res && res.affectedRows != null ? res.affectedRows : 0,
                        insertId: res && res.insertId != null ? String(res.insertId) : null,
                    });
                }
            };
            if (values && values.length) {
                this.raw.execute({ sql, values }, done);
            } else {
                this.raw.query({ sql }, done);
            }
        });
    }

    close() {
        if (this.closed) {
            return Promise.resolve();
        }
        // closed first: over TLS mysql2 may emit "write after end" while ending, which is not a lost connection
        this.closed = true;
        return new Promise(resolve => {
            let done = false;
            const finish = () => {
                if (!done) {
                    done = true;
                    this.raw.destroy();
                    resolve();
                }
            };
            this.raw.once('error', finish);
            this.raw.once('end', finish);
            this.raw.end(finish);
        });
    }

    destroy() {
        this.closed = true;
        this.raw.destroy();
    }
}

/**
 * Opens a connection.
 * @param {object} cfg  host, port, user, password, database, connectTimeout (ms), ssl {mode, ca, cert, key},
 *                      openStream (optional: async () => duplex, e.g. an SSH channel), readOnly
 */
async function connect(cfg) {
    // mysql2 would check an IP against the name "localhost" and fail with a misleading message
    if (cfg.ssl && cfg.ssl.mode === 'verify-full' && net.isIP(String(cfg.host || ''))) {
        throw new Error(`SSL mode verify-full needs the host name from the server certificate, not the IP address `
            + `${cfg.host}. Use the host name, or verify-ca.`);
    }
    const base = {
        host: cfg.host,
        port: cfg.port || 3306,
        user: cfg.user,
        password: cfg.password || undefined,
        database: cfg.database || undefined,
        connectTimeout: cfg.connectTimeout || 10000,
        charset: 'utf8mb4_general_ci',
        supportBigNumbers: true,
        bigNumberStrings: true,
        decimalNumbers: false,
        dateStrings: true,
        jsonStrings: true,
        multipleStatements: false,
        typeCast,
    };
    const ssl = sslOptions(cfg.ssl);
    // Without TLS, caching_sha2_password needs the server's RSA key. Fetching it over a plain connection is only
    // allowed when the user chose no encryption anyway (or "preferred" found a server without SSL).
    const plain = { ...base, ssl: undefined, allowPublicKeyRetrieval: true };
    // through an SSH tunnel each attempt needs its own channel
    const attempt = async options => rawConnect(cfg.openStream ? { ...options, stream: await cfg.openStream() }
        : options);
    let raw;
    try {
        raw = await attempt(ssl ? { ...base, ssl } : plain);
    } catch (err) {
        // "preferred" falls back to plain only when the server has no SSL at all
        const preferred = !cfg.ssl || !cfg.ssl.mode || cfg.ssl.mode === 'preferred';
        if (!(preferred && err && err.code === 'HANDSHAKE_NO_SSL_SUPPORT')) {
            throw err;
        }
        raw = await attempt(plain);
    }
    const conn = new MysqlConnection(raw, '');
    try {
        const r = await conn.query('SELECT VERSION() AS v');
        conn.version = String(r.rows[0].v);
        conn.flavor = /mariadb/i.test(conn.version) ? 'mariadb' : 'mysql';
        if (cfg.readOnly) {
            await conn.query('SET SESSION TRANSACTION READ ONLY');
        }
    } catch (err) {
        conn.destroy();
        throw err;
    }
    return conn;
}

/** Details for Test Connection: server version and the SSL cipher in use (empty when not encrypted). */
async function serverInfo(conn) {
    const r = await conn.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
    const cipher = r.rows.length ? String(r.rows[0].Value || '') : '';
    return { version: conn.version, flavor: conn.flavor, cipher };
}

function killQuery(control, threadId) {
    return control.query('KILL QUERY ' + Number(threadId));
}

function useSchema(schema) {
    return 'USE ' + quoteIdent(schema);
}

// ---------------------------------------------------------------- errors

/** Plain description of a driver error; never contains connection secrets. */
function describeError(err) {
    if (!err) {
        return { message: 'Unknown error', line: null, cancelled: false };
    }
    const cancelled = err.errno === 1317;
    if (err.sqlMessage) {
        const m = /at line (\d+)\s*$/.exec(err.sqlMessage);
        return {
            message: `[${err.sqlState || 'HY000'}][${err.errno}] ${err.sqlMessage}`,
            line: m ? Number(m[1]) : null,
            cancelled,
            authFailed: err.errno === 1045,
            duplicateColumn: err.errno === 1060,
            code: err.errno,
        };
    }
    return { message: err.code ? `${err.code}: ${err.message}` : String(err.message || err), line: null, cancelled };
}

// ---------------------------------------------------------------- metadata

function kindOfTable(type) {
    if (type === 'VIEW' || type === 'SYSTEM VIEW') {
        return 'view';
    }
    if (type === 'SEQUENCE') {
        return 'sequence';
    }
    return 'table';
}

async function listSchemas(db) {
    const r = await db.query('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME');
    return r.rows.map(x => ({ name: String(x.name) }));
}

async function listTables(db, schema) {
    const r = await db.query(
        'SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rowEstimate, ' +
        'TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
        [schema]);
    return r.rows.map(x => ({
        name: String(x.name),
        kind: kindOfTable(String(x.type)),
        engine: x.engine || null,
        rowEstimate: x.rowEstimate == null ? null : String(x.rowEstimate),
        comment: x.comment || '',
    }));
}

async function listColumns(db, schema) {
    const r = await db.query(
        'SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, ' +
        'COLUMN_DEFAULT AS defaultValue, COLUMN_KEY AS columnKey, EXTRA AS extra, COLUMN_COMMENT AS comment ' +
        'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION', [schema]);
    return r.rows.map(x => ({
        table: String(x.tableName),
        name: String(x.name),
        type: String(x.type),
        nullable: x.nullable === 'YES',
        // MariaDB reports a NULL default as the text NULL
        defaultValue: x.defaultValue == null || (db.flavor === 'mariadb' && x.defaultValue === 'NULL')
            ? null : String(x.defaultValue),
        key: { PRI: 'primary', UNI: 'unique', MUL: 'index' }[x.columnKey] || '',
        extra: x.extra || '',
        // MySQL marks expression defaults DEFAULT_GENERATED; generated columns are VIRTUAL / STORED (PERSISTENT)
        generated: /\b(VIRTUAL|STORED|PERSISTENT)\b/i.test(x.extra || ''),
        autoIncrement: /auto_increment/i.test(x.extra || ''),
        comment: x.comment || '',
    }));
}

async function listIndexes(db, schema) {
    const r = await db.query(
        'SELECT TABLE_NAME AS tableName, INDEX_NAME AS name, NON_UNIQUE AS nonUnique, COLUMN_NAME AS columnName, ' +
        'INDEX_TYPE AS type FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? ' +
        'ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX', [schema]);
    const byKey = new Map();
    for (const x of r.rows) {
        const key = x.tableName + '\0' + x.name;
        if (!byKey.has(key)) {
            byKey.set(key, {
                table: String(x.tableName),
                name: String(x.name),
                unique: String(x.nonUnique) === '0',
                primary: x.name === 'PRIMARY',
                type: x.type || '',
                columns: [],
            });
        }
        // functional key parts have no column name
        byKey.get(key).columns.push(x.columnName == null ? '(expression)' : String(x.columnName));
    }
    return [...byKey.values()];
}

async function listForeignKeys(db, schema) {
    const r = await db.query(
        'SELECT k.TABLE_NAME AS tableName, k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS columnName, ' +
        'k.REFERENCED_TABLE_SCHEMA AS refSchema, k.REFERENCED_TABLE_NAME AS refTable, ' +
        'k.REFERENCED_COLUMN_NAME AS refColumn, c.UPDATE_RULE AS onUpdate, c.DELETE_RULE AS onDelete ' +
        'FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS c ' +
        'ON c.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = k.CONSTRAINT_NAME ' +
        'AND c.TABLE_NAME = k.TABLE_NAME ' +
        'WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL ' +
        'ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION', [schema]);
    const byKey = new Map();
    for (const x of r.rows) {
        const key = x.tableName + '\0' + x.name;
        if (!byKey.has(key)) {
            byKey.set(key, {
                table: String(x.tableName),
                name: String(x.name),
                columns: [],
                refSchema: String(x.refSchema),
                refTable: String(x.refTable),
                refColumns: [],
                onUpdate: x.onUpdate || '',
                onDelete: x.onDelete || '',
            });
        }
        byKey.get(key).columns.push(String(x.columnName));
        byKey.get(key).refColumns.push(String(x.refColumn));
    }
    return [...byKey.values()];
}

async function listRoutines(db, schema) {
    const r = await db.query(
        'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type, DTD_IDENTIFIER AS returns, ROUTINE_COMMENT AS comment ' +
        'FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME', [schema]);
    return r.rows.map(x => ({
        name: String(x.name),
        kind: String(x.type).toLowerCase(),
        returns: x.returns || null,
        comment: x.comment || '',
    }));
}

async function listTriggers(db, schema) {
    const r = await db.query(
        'SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tableName, ACTION_TIMING AS timing, ' +
        'EVENT_MANIPULATION AS event FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ' +
        'ORDER BY EVENT_OBJECT_TABLE, TRIGGER_NAME', [schema]);
    return r.rows.map(x => ({ name: String(x.name), table: String(x.tableName), timing: x.timing, event: x.event }));
}

async function listEvents(db, schema) {
    const r = await db.query(
        'SELECT EVENT_NAME AS name, STATUS AS status, EVENT_TYPE AS type FROM information_schema.EVENTS ' +
        'WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME', [schema]);
    return r.rows.map(x => ({ name: String(x.name), status: x.status, type: x.type }));
}

const SHOW_CREATE = {
    table: 'TABLE', view: 'VIEW', procedure: 'PROCEDURE', function: 'FUNCTION', trigger: 'TRIGGER', event: 'EVENT',
};

async function showCreate(db, kind, schema, name) {
    const what = SHOW_CREATE[kind];
    if (!what) {
        throw new Error(`No DDL for ${kind}`);
    }
    const r = await db.query(`SHOW CREATE ${what} ${qualify(schema, name)}`);
    const row = r.rows[0] || {};
    const key = Object.keys(row).find(k => /^Create (Table|View|Procedure|Function|Event)$/.test(k)) ||
        Object.keys(row).find(k => k === 'SQL Original Statement');
    if (!key || row[key] == null) {
        throw new Error(`No DDL returned for ${schema}.${name} (missing privileges?)`);
    }
    return String(row[key]);
}

// ---------------------------------------------------------------- statements

function words(tokens) {
    return significant(tokens);
}

const READ_FIRST = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'HELP', 'USE', 'VALUES', 'TABLE']);
const WRITE_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE']);

/** True when a statement cannot change data or schema (as far as its text shows). */
function isReadOnlyStatement(tokens) {
    const sig = words(tokens);
    let i = 0;
    while (sig[i] && sig[i].text === '(') {
        i++;
    }
    const first = sig[i];
    if (!first || first.type !== 'word') {
        return false;
    }
    const w = first.upper;
    if (w === 'SET') {
        const next = sig[i + 1];
        return !(next && next.type === 'word' && ['PASSWORD', 'GLOBAL', 'PERSIST', 'PERSIST_ONLY', 'ROLE', 'DEFAULT']
            .includes(next.upper));
    }
    if (w === 'EXPLAIN' || w === 'DESCRIBE' || w === 'DESC') {
        // EXPLAIN ANALYZE runs the statement
        return !sig.some(t => t.type === 'word' && t.upper === 'ANALYZE') ||
            !sig.some(t => t.type === 'word' && WRITE_WORDS.has(t.upper));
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
            if (t.upper === 'INTO' && sig[j + 1] && sig[j + 1].type === 'word' &&
                ['OUTFILE', 'DUMPFILE'].includes(sig[j + 1].upper)) {
                return false;
            }
            if (t.upper === 'FOR' && sig[j + 1] && sig[j + 1].type === 'word' &&
                ['UPDATE', 'SHARE'].includes(sig[j + 1].upper)) {
                return false;
            }
        }
        return true;
    }
    return false;
}

/** Statement kind for the UI: 'select' for anything returning rows by design, else the first keyword. */
function statementKind(tokens) {
    const sig = words(tokens);
    const first = sig.find(t => t.type === 'word');
    return first ? first.upper.toLowerCase() : '';
}

/** UPDATE or DELETE without a top-level WHERE. */
function isDmlWithoutWhere(tokens) {
    const sig = words(tokens);
    const first = sig[0];
    if (!first || first.type !== 'word' || (first.upper !== 'UPDATE' && first.upper !== 'DELETE')) {
        return false;
    }
    let depth = 0;
    for (const t of sig) {
        if (t.text === '(') {
            depth++;
        } else if (t.text === ')') {
            depth--;
        } else if (depth === 0 && t.type === 'word' && t.upper === 'WHERE') {
            return false;
        }
    }
    return true;
}

// statements that commit an open transaction before they run (MySQL "implicit commit")
const IMPLICIT_COMMIT = new Set(['CREATE', 'ALTER', 'DROP', 'RENAME', 'TRUNCATE', 'LOCK', 'UNLOCK', 'GRANT', 'REVOKE',
    'ANALYZE', 'OPTIMIZE', 'REPAIR', 'LOAD', 'FLUSH', 'INSTALL', 'UNINSTALL']);

/**
 * What a statement does to the transaction: 'begin' (START TRANSACTION, BEGIN), 'end' (COMMIT, ROLLBACK,
 * SET autocommit = 1), 'implicit-commit' (DDL and others that commit first), or null.
 */
function transactionEffect(tokens) {
    const sig = words(tokens).filter(t => t.text !== ';');
    const w = sig.map(t => (t.type === 'word' ? t.upper : t.text));
    if (!w.length) {
        return null;
    }
    if (w[0] === 'START' && w[1] === 'TRANSACTION') {
        return 'begin';
    }
    if (w[0] === 'BEGIN' && (w.length === 1 || (w.length === 2 && w[1] === 'WORK'))) {
        return 'begin';
    }
    if ((w[0] === 'COMMIT' || w[0] === 'ROLLBACK') && !w.includes('TO')) {
        return 'end';
    }
    if (w[0] === 'SET' && w.some(x => x === 'AUTOCOMMIT') && /^(1|ON|TRUE)$/.test(w[w.length - 1])) {
        return 'end';
    }
    return IMPLICIT_COMMIT.has(w[0]) ? 'implicit-commit' : null;
}

function setAutocommit(on) {
    return 'SET autocommit = ' + (on ? 1 : 0);
}

function commitStatement() {
    return 'COMMIT';
}

function rollbackStatement() {
    return 'ROLLBACK';
}

/** Schema name if the statement is `USE x`. */
function parseUse(tokens) {
    const sig = words(tokens);
    if (sig.length >= 2 && sig[0].type === 'word' && sig[0].upper === 'USE' &&
        (sig[1].type === 'word' || sig[1].type === 'ident')) {
        return unquoteIdent(sig[1].text);
    }
    return null;
}

/**
 * Shape of a query: `null` unless it is a plain SELECT (or WITH … SELECT) that only reads; otherwise
 * `{ hasLimit, orderAt, body }`, where `body` is the text up to its last real token (no trailing `;` or comment) and
 * `orderAt` the offset of a top-level ORDER BY (or null).
 */
const NOT_PLAIN_SELECT = new Set(['INTO', 'FOR', 'LOCK', 'PROCEDURE', 'UPDATE', 'DELETE', 'INSERT', 'REPLACE']);

function selectShape(sql) {
    const sig = words(tokenize(sql, lex));
    let i = 0;
    while (sig[i] && sig[i].text === '(') {
        i++;
    }
    const first = sig[i];
    if (!first || first.type !== 'word' || (first.upper !== 'SELECT' && first.upper !== 'WITH')) {
        return null;
    }
    let depth = 0;
    let sawSelect = false;
    let hasLimit = false;
    let orderAt = null;
    for (let j = 0; j < sig.length; j++) {
        const t = sig[j];
        if (t.text === '(') {
            depth++;
        } else if (t.text === ')') {
            depth--;
        } else if (t.type === 'word' && depth === 0) {
            if (t.upper === 'SELECT') {
                sawSelect = true;
                orderAt = null; // ORDER BY of an earlier UNION part
            } else if (t.upper === 'ORDER' && sig[j + 1] && sig[j + 1].upper === 'BY') {
                orderAt = t.start;
            } else if (t.upper === 'LIMIT') {
                hasLimit = true;
            } else if (NOT_PLAIN_SELECT.has(t.upper)) {
                return null;
            }
        }
    }
    if (!sawSelect) {
        return null;
    }
    let last = sig.length - 1;
    while (last >= 0 && sig[last].text === ';') {
        last--;
    }
    // cut after the last real token, so a trailing line comment cannot swallow what is appended
    return { hasLimit, orderAt, body: sql.slice(0, sig[last].end) };
}

/** True for a SELECT that only reads and returns one result set, so it can be wrapped, sorted and paged. */
function isPlainSelect(sql) {
    return selectShape(sql) !== null;
}

function limitText(n, offset) {
    return ' LIMIT ' + Math.floor(Number(n)) + (offset > 0 ? ' OFFSET ' + Math.floor(Number(offset)) : '');
}

/**
 * `sql` with `LIMIT n [OFFSET k]` added when it is a plain SELECT without its own top-level LIMIT; null when no limit
 * applies.
 */
function limitClause(sql, n, offset = 0) {
    const shape = selectShape(sql);
    return shape && !shape.hasLimit ? shape.body + limitText(n, offset) : null;
}

/**
 * A page of a SELECT, sorted and filtered on the server, or null when `sql` is not a plain SELECT.
 * Sorting uses column positions, so duplicate or computed column names need no quoting. A sort replaces the query's
 * own top-level ORDER BY; only a filter, or a sort of a query with its own LIMIT, wraps the query as a derived table
 * (which needs unique column names).
 * @param {string} sql
 * @param {{limit: number, offset?: number, where?: string, orderBy?: {index: number, desc: boolean}[]}} o
 */
function pageQuery(sql, o) {
    const shape = selectShape(sql);
    if (!shape) {
        return null;
    }
    const where = (o.where || '').trim().replace(/;+\s*$/, '');
    const orderBy = o.orderBy || [];
    if (!where && !orderBy.length) {
        return shape.hasLimit ? (o.offset > 0 ? null : shape.body) : shape.body + limitText(o.limit, o.offset);
    }
    const order = orderBy.length
        ? '\nORDER BY ' + orderBy.map(s => (Math.floor(Number(s.index)) + 1) + (s.desc ? ' DESC' : '')).join(', ')
        : '';
    if (!where && !shape.hasLimit) {
        const base = shape.orderAt === null ? shape.body : sql.slice(0, shape.orderAt).trimEnd();
        return base + order + limitText(o.limit, o.offset);
    }
    let out = `SELECT * FROM (\n${shape.body}\n) AS q`;
    if (where) {
        out += `\nWHERE ${where}`;
    }
    // on its own line: the user's condition may end in a line comment
    return out + order + '\n' + limitText(o.limit, o.offset).trim();
}

function explain(sql) {
    return 'EXPLAIN ' + sql;
}

function selectFrom(schema, table, columns) {
    const cols = columns && columns.length ? columns.map(c => quoteIdent(c)).join(', ') : '*';
    return `SELECT ${cols}\nFROM ${qualify(schema, table)}`;
}

// ---------------------------------------------------------------- editing table data

const INT_BITS = { tinyint: 8, smallint: 16, mediumint: 24, int: 32, integer: 32, bigint: 64 };
const BYTE_TYPES = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob']);
const SPATIAL_TYPES = new Set(['geometry', 'point', 'linestring', 'polygon', 'multipoint', 'multilinestring',
    'multipolygon', 'geometrycollection', 'geomcollection']);
const TEXT_LENGTH_TYPES = new Set(['char', 'varchar']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?)?$/;
const TIME_RE = /^-?\d{1,3}:\d{2}(:\d{2}(\.\d{1,6})?)?$/;

/** `{ base, args, unsigned }` of a COLUMN_TYPE such as `decimal(10,2) unsigned` or `enum('a','b')`. */
function parseColumnType(columnType) {
    const t = String(columnType || '').trim();
    const m = /^([a-z]+)\s*(?:\((.*)\))?(.*)$/is.exec(t);
    if (!m) {
        return { base: t.toLowerCase(), args: '', unsigned: false };
    }
    return { base: m[1].toLowerCase(), args: m[2] || '', unsigned: /\bunsigned\b/i.test(m[3] || '') };
}

/** Members of an `enum(…)` or `set(…)` type, or null. */
function enumValues(columnType) {
    const { base, args } = parseColumnType(columnType);
    if (base !== 'enum' && base !== 'set') {
        return null;
    }
    const out = [];
    const re = /'((?:[^'\\]|''|\\.)*)'/g;
    let m;
    while ((m = re.exec(args))) {
        out.push(m[1].replace(/''/g, "'").replace(/\\(.)/g, '$1'));
    }
    return out;
}

/**
 * How the table editor may edit a column: 'text', 'json', 'enum', 'bits' (BIT typed as a number), 'bytes' (loaded
 * from a file), or 'none' (generated and spatial columns).
 * @param {{type: string, generated?: boolean}} col  a column from listColumns
 */
function editKind(col) {
    if (col.generated) {
        return 'none';
    }
    const { base } = parseColumnType(col.type);
    if (SPATIAL_TYPES.has(base)) {
        return 'none';
    }
    if (base === 'bit') {
        return 'bits';
    }
    if (BYTE_TYPES.has(base)) {
        return 'bytes';
    }
    if (base === 'json') {
        return 'json';
    }
    if (base === 'enum') {
        return 'enum';
    }
    return 'text';
}

function bitWidth(columnType) {
    const n = Number(parseColumnType(columnType).args || 1);
    return Number.isInteger(n) && n > 0 ? n : 1;
}

/** BIT input as written by the user (`b'101'`, `0b101`, `0x1f` or decimal digits) → BigInt, or null. */
function parseBits(text) {
    const s = text.trim();
    let m;
    if ((m = /^b'([01]*)'$/i.exec(s)) || (m = /^0b([01]+)$/.exec(s))) {
        return m[1] ? BigInt('0b' + m[1]) : 0n;
    }
    if ((m = /^x'([0-9a-f]*)'$/i.exec(s)) || (m = /^0x([0-9a-f]+)$/i.exec(s))) {
        return m[1] ? BigInt('0x' + m[1]) : 0n;
    }
    return /^\d+$/.test(s) ? BigInt(s) : null;
}

/**
 * Why `text` cannot go into the column, or null when it can (as far as the client can tell; the server has the
 * last word). Numbers are checked as text, never through a JavaScript number.
 */
function checkValue(col, text) {
    const { base, args, unsigned } = parseColumnType(col.type);
    if (INT_BITS[base]) {
        if (!/^[+-]?\d+$/.test(text.trim())) {
            return 'Not a whole number.';
        }
        const v = BigInt(text.trim());
        const bits = BigInt(INT_BITS[base]);
        const min = unsigned ? 0n : -(1n << (bits - 1n));
        const max = unsigned ? (1n << bits) - 1n : (1n << (bits - 1n)) - 1n;
        return v < min || v > max ? `Out of range for ${col.type} (${min} … ${max}).` : null;
    }
    if (base === 'decimal' || base === 'numeric' || base === 'dec' || base === 'fixed') {
        const m = /^[+-]?(\d*)(?:\.(\d*))?$/.exec(text.trim());
        if (!m || (!m[1] && !m[2])) {
            return 'Not a decimal number.';
        }
        if (unsigned && text.trim().startsWith('-') && /[1-9]/.test(text)) {
            return 'Negative numbers do not fit an unsigned column.';
        }
        const [p, sc] = args.split(',').map(x => Number(x.trim()));
        const precision = Number.isInteger(p) ? p : 10;
        const scale = Number.isInteger(sc) ? sc : 0;
        const intDigits = m[1].replace(/^0+/, '').length;
        return intDigits > precision - scale
            ? `Too many digits before the decimal point for ${col.type}.` : null;
    }
    if (base === 'float' || base === 'double' || base === 'real') {
        return /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text.trim()) ? null : 'Not a number.';
    }
    if (base === 'year') {
        return /^\d{1,4}$/.test(text.trim()) ? null : 'Not a year.';
    }
    if (base === 'date') {
        return DATE_RE.test(text.trim()) ? null : 'Not a date (YYYY-MM-DD).';
    }
    if (base === 'datetime' || base === 'timestamp') {
        return DATETIME_RE.test(text.trim()) ? null : 'Not a date and time (YYYY-MM-DD hh:mm:ss).';
    }
    if (base === 'time') {
        return TIME_RE.test(text.trim()) ? null : 'Not a time (hh:mm:ss).';
    }
    if (base === 'bit') {
        const v = parseBits(text);
        if (v === null) {
            return "Not a bit value (a number, b'0101' or 0x1f).";
        }
        return v >= 1n << BigInt(bitWidth(col.type)) ? `Too large for ${col.type}.` : null;
    }
    if (base === 'json') {
        try {
            JSON.parse(text);
            return null;
        } catch (err) {
            return `Not valid JSON: ${err.message}`;
        }
    }
    if (base === 'enum') {
        return enumValues(col.type).includes(text) ? null : `Not one of ${args}.`;
    }
    if (base === 'set') {
        const members = enumValues(col.type);
        const bad = text === '' ? [] : text.split(',').filter(x => !members.includes(x));
        return bad.length ? `Not in the set: ${bad.join(', ')}.` : null;
    }
    if (TEXT_LENGTH_TYPES.has(base)) {
        const n = Number(args);
        return Number.isInteger(n) && [...text].length > n ? `Longer than ${n} characters.` : null;
    }
    return null;
}

/** Value handed to the driver for text typed into a column: the text itself, or bytes for BIT. */
function paramValue(col, text) {
    if (parseColumnType(col.type).base !== 'bit') {
        return text;
    }
    const bytes = Math.ceil(bitWidth(col.type) / 8);
    const hex = parseBits(text).toString(16).padStart(bytes * 2, '0');
    return Buffer.from(hex, 'hex');
}

function placeholders(n) {
    return new Array(n).fill('?').join(', ');
}

function keyCondition(key) {
    return key.map(k => quoteIdent(k.column) + ' = ?').join(' AND ');
}

/**
 * Parameterized statements for the table editor. `set` items with `isDefault` become `= DEFAULT` (UPDATE) or are left
 * out (INSERT). Values are strings, null or Buffers and never become part of the SQL text.
 * @returns {{sql: string, values: Array}}
 */
function insertRow(schema, table, set) {
    const cols = set.filter(s => !s.isDefault);
    if (!cols.length) {
        return { sql: `INSERT INTO ${qualify(schema, table)} () VALUES ()`, values: [] };
    }
    return {
        sql: `INSERT INTO ${qualify(schema, table)} (${cols.map(s => quoteIdent(s.column)).join(', ')}) ` +
            `VALUES (${placeholders(cols.length)})`,
        values: cols.map(s => s.value),
    };
}

function updateRow(schema, table, set, key) {
    const parts = set.map(s => quoteIdent(s.column) + (s.isDefault ? ' = DEFAULT' : ' = ?'));
    return {
        sql: `UPDATE ${qualify(schema, table)} SET ${parts.join(', ')} WHERE ${keyCondition(key)}`,
        values: [...set.filter(s => !s.isDefault).map(s => s.value), ...key.map(k => k.value)],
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
    const one = '(' + placeholders(columns.length) + ')';
    return `INSERT INTO ${qualify(schema, table)} (${columns.map(quoteIdent).join(', ')}) VALUES ` +
        new Array(rowCount).fill(one).join(', ');
}

/** Most placeholders one prepared statement may have. */
const MAX_PARAMS = 65535;

function deleteRow(schema, table, key) {
    return {
        sql: `DELETE FROM ${qualify(schema, table)} WHERE ${keyCondition(key)}`,
        values: key.map(k => k.value),
    };
}

const PREVIEW_HEX_BYTES = 64;

/** A statement with its values written in, for reading only (the statement runs with parameters). */
function previewSql(sql, values) {
    let i = 0;
    return tokenize(sql, lex).map(t => {
        if (t.type !== 'param' || t.text !== '?') {
            return t.text;
        }
        const v = values[i++];
        if (v === null || v === undefined) {
            return 'NULL';
        }
        if (Buffer.isBuffer(v)) {
            return v.length > PREVIEW_HEX_BYTES
                ? `X'${v.subarray(0, PREVIEW_HEX_BYTES).toString('hex')}…' /* ${v.length} bytes */`
                : `X'${v.toString('hex')}'`;
        }
        return quoteString(v);
    }).join('');
}

// ---------------------------------------------------------------- dumps

function dumpHeader(schema, version) {
    return [
        `-- DB4Code dump of schema ${schema}`,
        `-- Server ${version}, ${new Date().toISOString()}`,
        '',
        'SET NAMES utf8mb4;',
        'SET FOREIGN_KEY_CHECKS = 0;',
        "SET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';",
        '',
    ].join('\n') + '\n';
}

function dumpFooter() {
    return '\nSET FOREIGN_KEY_CHECKS = 1;\n';
}

function dropTableIfExists(table, kind) {
    return `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS ${quoteIdent(table)};`;
}

/** A stored program in a dump, between DELIMITER lines, so its body can contain semicolons. */
function delimited(ddl) {
    return `DELIMITER ;;\n${ddl} ;;\nDELIMITER ;`;
}

/** SHOW CREATE output made schema-neutral: the dump restores into any schema. */
function unqualifyDdl(ddl, schema) {
    return ddl.split(quoteIdent(schema) + '.').join('');
}

/**
 * mysqldump (or mariadb-dump) arguments. The password goes into a defaults file passed first; it never appears on
 * the command line.
 * @param {object} c  host, port, user, schema, tables, ssl {mode, ca, cert, key}, mariadbClient, mariadbServer
 * @param {string} defaultsFile
 */
function dumpToolArgs(c, defaultsFile) {
    const args = [`--defaults-extra-file=${defaultsFile}`, `--host=${c.host}`, `--port=${c.port}`, `--user=${c.user}`,
        '--single-transaction', '--routines', '--triggers', '--events', '--hex-blob',
        '--default-character-set=utf8mb4'];
    const mode = (c.ssl && c.ssl.mode) || 'preferred';
    if (c.mariadbClient) {
        if (mode === 'disabled') {
            args.push('--skip-ssl');
        } else if (mode !== 'preferred') {
            args.push('--ssl');
            if (mode === 'verify-ca' || mode === 'verify-full') {
                args.push('--ssl-verify-server-cert');
            }
        }
    } else {
        const m = { disabled: 'DISABLED', preferred: 'PREFERRED', required: 'REQUIRED', 'verify-ca': 'VERIFY_CA',
            'verify-full': 'VERIFY_IDENTITY' }[mode];
        args.push(`--ssl-mode=${m}`);
        if (c.mariadbServer) {
            args.push('--column-statistics=0'); // MariaDB has no column statistics table
        }
    }
    for (const [opt, file] of [['--ssl-ca', c.ssl && c.ssl.ca], ['--ssl-cert', c.ssl && c.ssl.cert],
        ['--ssl-key', c.ssl && c.ssl.key]]) {
        if (file) {
            args.push(`${opt}=${file}`);
        }
    }
    args.push(c.schema, ...(c.tables || []));
    return args;
}

/** Content of the defaults file for dumpToolArgs. */
function dumpToolDefaults(password) {
    return `[client]\npassword="${String(password).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`;
}

function beginStatement() {
    return 'START TRANSACTION';
}

// ---------------------------------------------------------------- formatting and names

/**
 * One statement formatted with sql-formatter. Throws when sql-formatter cannot parse it.
 * @param {string} sql
 * @param {{keywordCase?: string, tabWidth?: number, useTabs?: boolean, flavor?: string}} o
 */
function formatStatement(sql, o = {}) {
    return sqlFormatter.format(sql, {
        language: o.flavor === 'mariadb' ? 'mariadb' : 'mysql',
        keywordCase: ['upper', 'lower', 'preserve'].includes(o.keywordCase) ? o.keywordCase : 'upper',
        tabWidth: o.tabWidth || 4,
        useTabs: Boolean(o.useTabs),
        paramTypes: { positional: true, named: [':'] },
    });
}

/** Stored programs keep their own layout: sql-formatter does not know their bodies well enough. */
function keepFormatting(sql) {
    const sig = words(tokenize(sql, lex)).filter(t => t.type === 'word').slice(0, 4).map(t => t.upper);
    if (sig[0] !== 'CREATE') {
        return false;
    }
    return sig.some(w => ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'].includes(w));
}

let keywordSet = null;

/** True when a name has to be quoted to be used as an identifier. */
function identNeedsQuote(name) {
    if (!keywordSet) {
        keywordSet = new Set(keywords);
    }
    return !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || /^\d+$/.test(name) || keywordSet.has(name.toUpperCase());
}

/** Identifier as it is written into SQL: quoted only when needed. */
function writeIdent(name) {
    return identNeedsQuote(name) ? quoteIdent(name) : name;
}

// ---------------------------------------------------------------- vocabulary

const keywords = `ACCESSIBLE ADD ALL ALTER ANALYZE AND AS ASC BEFORE BEGIN BETWEEN BIGINT BINARY BLOB BOTH BY CALL
CASCADE CASE CHANGE CHAR CHARACTER CHECK COLLATE COLUMN COMMIT CONDITION CONSTRAINT CONTINUE CONVERT CREATE CROSS
CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURSOR DATABASE DATABASES DECIMAL DECLARE DEFAULT DELAYED DELETE DELIMITER
DESC DESCRIBE DISTINCT DIV DO DOUBLE DROP DUPLICATE EACH ELSE ELSEIF END ENGINE ENUM ESCAPE EVENT EXISTS EXIT EXPLAIN
FALSE FETCH FLOAT FOR FORCE FOREIGN FROM FULLTEXT FUNCTION GRANT GROUP HAVING IF IGNORE IN INDEX INNER INSERT INT
INTEGER INTERVAL INTO IS ITERATE JOIN JSON KEY KEYS KILL LATERAL LEADING LEAVE LEFT LIKE LIMIT LINES LOAD LOCK LONGTEXT
LOOP MEDIUMTEXT MOD MODIFY NATURAL NOT NULL OFFSET ON OPTIMIZE OR ORDER OUTER OVER PARTITION PRIMARY PROCEDURE RANGE
READ RECURSIVE REFERENCES REGEXP RENAME REPEAT REPLACE RESTRICT RETURN RETURNS REVOKE RIGHT ROLLBACK ROW ROWS SCHEMA
SCHEMAS SELECT SET SHOW SIGNAL SMALLINT SPATIAL START STRAIGHT_JOIN TABLE TEMPORARY TEXT THEN TINYINT TO TRAILING
TRANSACTION TRIGGER TRUE TRUNCATE UNION UNIQUE UNLOCK UNSIGNED UPDATE USE USING VALUES VARBINARY VARCHAR VIEW WHEN WHERE
WHILE WINDOW WITH XOR ZEROFILL`.split(/\s+/);

const functions = `ABS ADDDATE AES_DECRYPT AES_ENCRYPT ANY_VALUE ASCII AVG BIN BIT_AND BIT_COUNT BIT_LENGTH BIT_OR
BIT_XOR CAST CEIL CEILING CHAR_LENGTH COALESCE CONCAT CONCAT_WS CONVERT_TZ COUNT CRC32 CUME_DIST CURDATE CURTIME
DATE DATE_ADD DATE_FORMAT DATE_SUB DATEDIFF DAY DAYNAME DAYOFMONTH DAYOFWEEK DAYOFYEAR DENSE_RANK ELT EXP EXTRACT
FIELD FIND_IN_SET FIRST_VALUE FLOOR FORMAT FROM_BASE64 FROM_DAYS FROM_UNIXTIME GREATEST GROUP_CONCAT HEX HOUR IF
IFNULL INET_ATON INET_NTOA INSERT INSTR JSON_ARRAY JSON_ARRAYAGG JSON_CONTAINS JSON_EXTRACT JSON_KEYS JSON_LENGTH
JSON_OBJECT JSON_OBJECTAGG JSON_SET JSON_TABLE JSON_UNQUOTE JSON_VALUE LAG LAST_DAY LAST_INSERT_ID LAST_VALUE LCASE
LEAD LEAST LEFT LENGTH LN LOCATE LOG LOWER LPAD LTRIM MAKEDATE MAX MD5 MICROSECOND MID MIN MINUTE MOD MONTH MONTHNAME
NOW NTH_VALUE NTILE NULLIF OCT PERCENT_RANK PERIOD_DIFF PI POSITION POW POWER QUARTER RAND RANK REGEXP_LIKE
REGEXP_REPLACE REGEXP_SUBSTR REPEAT REPLACE REVERSE RIGHT ROUND ROW_COUNT ROW_NUMBER RPAD RTRIM SEC_TO_TIME SECOND
SHA1 SHA2 SIGN SLEEP SPACE SQRT STD STDDEV STR_TO_DATE STRCMP SUBDATE SUBSTR SUBSTRING SUBSTRING_INDEX SUM SYSDATE
TIME TIME_FORMAT TIME_TO_SEC TIMEDIFF TIMESTAMP TIMESTAMPADD TIMESTAMPDIFF TO_BASE64 TO_DAYS TRIM TRUNCATE UCASE
UNHEX UNIX_TIMESTAMP UPPER UTC_DATE UTC_TIMESTAMP UUID UUID_SHORT VARIANCE VERSION WEEK WEEKDAY YEAR YEARWEEK`
    .split(/\s+/);

const ddl = require('./mysql-ddl')({ quoteIdent, quoteString, qualify, writeIdent });

module.exports = {
    ...ddl,
    id: 'mysql',
    label: 'MySQL / MariaDB',
    defaultPort: 3306,
    lex,
    quoteIdent,
    quoteString,
    sqlLiteral,
    qualify,
    unquoteIdent,
    typeMapping,
    columnInfo,
    connect,
    serverInfo,
    killQuery,
    useSchema,
    describeError,
    listSchemas,
    listTables,
    listColumns,
    listIndexes,
    listForeignKeys,
    listRoutines,
    listTriggers,
    listEvents,
    showCreate,
    isReadOnlyStatement,
    isDmlWithoutWhere,
    statementKind,
    parseUse,
    transactionEffect,
    setAutocommit,
    commitStatement,
    rollbackStatement,
    limitClause,
    isPlainSelect,
    pageQuery,
    explain,
    selectFrom,
    beginStatement,
    editKind,
    enumValues,
    checkValue,
    paramValue,
    insertRow,
    insertLiteral,
    insertLiteralRows,
    insertRowsSql,
    maxParams: MAX_PARAMS,
    dumpHeader,
    dumpFooter,
    dropTableIfExists,
    delimited,
    unqualifyDdl,
    dumpToolArgs,
    dumpToolDefaults,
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
    typeCast,
    MysqlConnection,
};
