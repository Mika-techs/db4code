'use strict';
// One live connection definition: a metadata connection, one connection per console (so session state such as the
// current schema or an open transaction belongs to that console), and a control connection for cancelling.

const { EventEmitter } = require('events');
const { split } = require('./splitter');
const { Tunnel } = require('./ssh');

class Session extends EventEmitter {
    /**
     * @param {object} def  normalized connection definition
     * @param {object} dialect
     * @param {object} opts
     * @param {(kind: string) => Promise<string|undefined>} opts.secret  stored secret of the given kind
     * @param {(def: object) => Promise<string|undefined>} [opts.askPassword]  asked when no password is stored
     * @param {(line: string) => void} [opts.log]
     * @param {(kind: string, def: object) => Promise<string|undefined>} [opts.askSecret]  SSH password / passphrase
     * @param {(def: object, fingerprint: string) => Promise<boolean>} [opts.verifyHostKey]  SSH host key check
     * @param {string} [opts.database]  for dialects with a database level (PostgreSQL): the database of this session
     * @param {Session} [opts.parent]  the connection's main session; its password and SSH tunnel are shared
     */
    constructor(def, dialect, opts) {
        super();
        this.def = def;
        this.dialect = dialect;
        this.opts = opts;
        this.status = 'disconnected';
        this.error = null;
        this.meta = null;
        this.metaPromise = null;
        this.control = null;
        this.consoles = new Map(); // key -> { conn, schema, running, pending, inTx }
        this.manual = new Set(); // console keys in manual transaction mode
        this.password = undefined;
        this.serverVersion = '';
        this.flavor = '';
        this.disconnects = 0; // lets the explorer collapse the node, so it does not reconnect right away
        this.tunnel = null;
        this.tunnelPromise = null;
        this.parent = opts.parent || null;
        // MySQL: the database to open is the schema; PostgreSQL: one database per session, schemas inside it
        this.hasDatabases = Boolean(dialect.hasDatabases);
        this.database = this.hasDatabases ? opts.database || def.database || dialect.defaultDatabase : undefined;
    }

    /** What to open a connection on: the session's database, or for MySQL the schema (or the default one). */
    target(schema) {
        return this.hasDatabases ? this.database : schema || this.def.database || undefined;
    }

    /** The SSH tunnel of this connection, connected on first use. */
    async sshTunnel() {
        if (this.parent) {
            return this.parent.sshTunnel();
        }
        if (this.tunnel && this.tunnel.client) {
            return this.tunnel;
        }
        if (!this.tunnelPromise) {
            this.tunnelPromise = this.openTunnel().finally(() => {
                this.tunnelPromise = null;
            });
        }
        return this.tunnelPromise;
    }

    async openTunnel() {
        const ssh = this.def.ssh;
        const secret = async kind => {
            let v = ssh.savePassword ? await this.opts.secret(kind) : undefined;
            if (v === undefined && this.opts.askSecret) {
                v = await this.opts.askSecret(kind, this.def);
                if (v === undefined) {
                    throw Object.assign(new Error('SSH login cancelled'), { userCancelled: true });
                }
            }
            return v;
        };
        const verifyHostKey = fp => (this.opts.verifyHostKey ? this.opts.verifyHostKey(this.def, fp)
            : Promise.resolve(false));
        const o = { verifyHostKey, timeoutMs: this.def.connectTimeout * 1000 };
        if (ssh.auth === 'password') {
            o.password = await secret('sshPassword');
        } else if (ssh.auth === 'key') {
            o.passphrase = ssh.savePassword ? await this.opts.secret('sshPassphrase') : undefined;
        }
        if (this.tunnel) {
            this.tunnel.close();
        }
        let t = new Tunnel(ssh, o);
        try {
            await t.connect();
        } catch (err) {
            // an encrypted key without a stored passphrase: ask once
            if (ssh.auth !== 'key' || o.passphrase !== undefined || !/passphrase/i.test(err.message) ||
                !this.opts.askSecret) {
                throw err;
            }
            o.passphrase = await secret('sshPassphrase');
            t = new Tunnel(ssh, o);
            await t.connect();
        }
        this.tunnel = t;
        return t;
    }

    setStatus(status, error) {
        this.status = status;
        this.error = error || null;
        this.emit('status', status, this.error);
    }

    log(line) {
        if (this.opts.log) {
            this.opts.log(line);
        }
    }

    async resolvePassword() {
        if (this.parent) {
            return this.parent.resolvePassword();
        }
        if (this.password !== undefined) {
            return this.password;
        }
        let pw = this.def.savePassword ? await this.opts.secret('password') : undefined;
        if (pw === undefined && this.opts.askPassword) {
            pw = await this.opts.askPassword(this.def);
            if (pw === undefined) {
                throw Object.assign(new Error('Password not entered'), { userCancelled: true });
            }
        }
        this.password = pw || '';
        return this.password;
    }

    async open(database) {
        const d = this.def;
        // a fresh channel per attempt: "preferred" SSL may reconnect without TLS
        const tunnel = d.ssh && d.ssh.enabled ? await this.sshTunnel() : null;
        const conn = await this.dialect.connect({
            openStream: tunnel ? () => tunnel.forward(d.host, d.port) : undefined,
            host: d.host,
            port: d.port,
            user: d.user,
            password: await this.resolvePassword(),
            database: database || undefined,
            connectTimeout: d.connectTimeout * 1000,
            ssl: d.ssl,
            readOnly: d.readOnly,
        });
        try {
            for (const s of split(d.initSql || '', this.dialect.lex)) {
                await conn.query(s.text);
            }
        } catch (err) {
            conn.destroy();
            throw err;
        }
        this.serverVersion = conn.version;
        this.flavor = conn.flavor;
        return conn;
    }

    /** The metadata connection, opened on first use. Drives the status shown in the explorer. */
    connect() {
        if (this.meta && !this.meta.closed) {
            return Promise.resolve(this.meta);
        }
        if (!this.metaPromise) {
            this.setStatus('connecting');
            const started = Date.now();
            this.metaPromise = this.open(this.target()).then(conn => {
                this.meta = conn;
                this.metaPromise = null;
                conn.onClose = err => {
                    this.meta = null;
                    if (err && this.status === 'connected') {
                        this.log(`Connection "${this.def.name}" lost: ${this.dialect.describeError(err).message}`);
                    }
                };
                const where = this.hasDatabases ? `"${this.def.name}" / ${this.database}` : `"${this.def.name}"`;
                this.log(`Connected to ${where} (${conn.version}) in ${Date.now() - started} ms`);
                this.setStatus('connected');
                return conn;
            }, err => {
                this.metaPromise = null;
                if (this.dialect.describeError(err).authFailed) {
                    // ask again next time
                    (this.parent || this).password = undefined;
                }
                this.setStatus(err && err.userCancelled ? 'disconnected' : 'error',
                    err && err.userCancelled ? null : this.dialect.describeError(err).message);
                throw err;
            });
        }
        return this.metaPromise;
    }

    /** `{ query, flavor }` for the dialect's metadata functions. */
    async metaDb() {
        const conn = await this.connect();
        return { query: (sql, values) => conn.query(sql, values), flavor: conn.flavor };
    }

    async consoleConnection(key, schema) {
        let c = this.consoles.get(key);
        if (!c || c.conn.closed) {
            await this.connect();
            const conn = await this.open(this.target(schema));
            const off = this.manual.has(key) && this.dialect.setAutocommit(false);
            if (off) {
                await conn.query(off);
            }
            if ('metaDb' in conn) {
                // result columns name their tables by id; the metadata connection looks the names up
                conn.metaDb = () => this.metaDb();
            }
            c = {
                conn, schema: this.hasDatabases ? '' : schema || this.def.database || '', running: false, pending: 0,
                inTx: false,
            };
            this.consoles.set(key, c);
            conn.onClose = err => {
                if (this.consoles.get(key) === c) {
                    this.consoles.delete(key);
                    if (c.pending > 0 && err) {
                        // the server rolled the open transaction back
                        this.emit('txLost', key, c.pending);
                    }
                    this.emit('tx', key);
                }
            };
        }
        if (schema && c.schema !== schema) {
            await c.conn.query(this.dialect.useSchema(schema));
            c.schema = schema;
        }
        return c;
    }

    isRunning(key) {
        const c = this.consoles.get(key);
        return Boolean(c && c.running);
    }

    /**
     * Runs one statement on the console's connection.
     * @param {string} key  console identity (document URI)
     * @param {string} sql
     * @param {{schema?: string, onColumns, onRows, onOk}} handlers
     */
    async run(key, sql, handlers) {
        const c = await this.consoleConnection(key, handlers.schema);
        if (c.running) {
            throw new Error('A statement is still running in this console.');
        }
        c.running = true;
        try {
            await this.beginIfManual(key, c);
            await c.conn.execute(sql, handlers);
        } finally {
            c.running = false;
        }
        return c;
    }

    /**
     * Runs one data-changing statement on the console's connection; with values as a prepared statement.
     * @returns {Promise<{affectedRows: number, insertId: string|null}>}
     */
    async change(key, sql, values) {
        const c = await this.consoleConnection(key);
        if (c.running) {
            throw new Error('A statement is still running on this connection.');
        }
        c.running = true;
        try {
            await this.beginIfManual(key, c);
            return await c.conn.change(sql, values);
        } finally {
            c.running = false;
        }
    }

    // ------------------------------------------------------------ transactions

    /**
     * Without an autocommit switch (PostgreSQL), manual mode means: open a transaction before a statement whenever
     * none is open on the server.
     */
    async beginIfManual(key, c) {
        if (this.manual.has(key) && this.dialect.setAutocommit(false) === null && !c.conn.inTransaction) {
            await c.conn.query(this.dialect.beginStatement());
        }
    }

    /** `{ manual, pending, open }` of a console: open means a transaction may hold uncommitted changes. */
    txState(key) {
        const c = this.consoles.get(key);
        const manual = this.manual.has(key);
        const pending = c ? c.pending : 0;
        return { manual, pending, open: Boolean(c && (manual || c.inTx) && pending > 0) };
    }

    /** Statements with uncommitted changes, over all consoles of this connection. */
    pendingTotal() {
        let n = 0;
        for (const c of this.consoles.values()) {
            n += c.pending;
        }
        return n;
    }

    /**
     * Switches a console between auto-commit and manual transactions. Turning auto-commit back on commits what is
     * pending (that is what the server does), so callers ask first.
     */
    async setManual(key, manual) {
        if (manual) {
            this.manual.add(key);
        } else {
            this.manual.delete(key);
        }
        const c = this.consoles.get(key);
        if (c && !c.conn.closed) {
            const sql = this.dialect.setAutocommit(!manual);
            if (sql) {
                await c.conn.query(sql);
            } else if (!manual && c.conn.inTransaction) {
                // what SET autocommit = 1 does on MySQL: commit what is open
                await c.conn.query(this.dialect.commitStatement());
            }
            if (!manual) {
                c.pending = 0;
                c.inTx = false;
            }
        }
        this.emit('tx', key);
    }

    /** Counts a statement that ran in a console, so the status bar can show what is not committed yet. */
    noteStatement(key, effect, readOnly) {
        const c = this.consoles.get(key);
        if (!c) {
            return;
        }
        if (effect === 'begin') {
            c.inTx = true;
            c.pending = 0; // START TRANSACTION commits what was open before
        } else if (effect === 'end' || effect === 'implicit-commit') {
            c.inTx = false;
            c.pending = 0;
        } else if (!readOnly && (this.manual.has(key) || c.inTx)) {
            c.pending++;
        }
        this.emit('tx', key);
    }

    async commit(key) {
        await this.endTransaction(key, this.dialect.commitStatement());
    }

    async rollback(key) {
        await this.endTransaction(key, this.dialect.rollbackStatement());
    }

    async endTransaction(key, sql) {
        const c = this.consoles.get(key);
        if (!c || c.conn.closed) {
            return;
        }
        if (c.running) {
            throw new Error('A statement is still running in this console. Stop it first.');
        }
        await c.conn.query(sql);
        c.pending = 0;
        c.inTx = false;
        this.emit('tx', key);
    }

    /** Remembers a `USE` the user ran, so the next run does not switch back. */
    noteSchema(key, schema) {
        const c = this.consoles.get(key);
        if (c) {
            c.schema = schema;
        }
    }

    async cancel(key) {
        const c = this.consoles.get(key);
        if (!c || !c.running) {
            return false;
        }
        if (!this.control || this.control.closed) {
            this.control = await this.open(this.target());
        }
        await this.dialect.killQuery(this.control, c.conn.threadId);
        return true;
    }

    async closeConsole(key) {
        const c = this.consoles.get(key);
        this.manual.delete(key);
        if (c) {
            this.consoles.delete(key);
            await c.conn.close().catch(() => c.conn.destroy());
            this.emit('tx', key);
        }
    }

    async disconnect() {
        const all = [...this.consoles.values()].map(c => c.conn);
        this.consoles.clear();
        if (this.meta) {
            all.push(this.meta);
        }
        if (this.control) {
            all.push(this.control);
        }
        this.meta = null;
        this.control = null;
        await Promise.all(all.map(conn => conn.close().catch(() => conn.destroy())));
        if (this.tunnel && !this.parent) {
            this.tunnel.close();
        }
        this.tunnel = null;
        this.disconnects++;
        this.setStatus('disconnected');
    }
}

/**
 * Opens and closes one connection to report version, cipher and time; used by Test Connection.
 * @param {object} [ssh]  `{ secrets: {sshPassword, sshPassphrase}, askSecret, verifyHostKey }` for an SSH tunnel
 */
async function testConnection(def, password, dialect, ssh = {}) {
    const started = Date.now();
    const secrets = { password, ...(ssh.secrets || {}) };
    const s = new Session(def, dialect, {
        secret: async kind => secrets[kind], askSecret: ssh.askSecret, verifyHostKey: ssh.verifyHostKey,
    });
    s.password = password || '';
    try {
        const conn = await s.open(s.target());
        try {
            const info = await dialect.serverInfo(conn);
            return { ...info, ms: Date.now() - started };
        } finally {
            await conn.close().catch(() => conn.destroy());
        }
    } finally {
        if (s.tunnel) {
            s.tunnel.close();
        }
    }
}

module.exports = { Session, testConnection };
