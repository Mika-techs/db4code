'use strict';
// Connection definitions: model, validation, storage and import. Plain Node: VS Code's globalState, SecretStorage and
// the workspace file are passed in, so tests can use fakes.
//
// Secrets never enter a definition. `normalize` drops anything not in the model, so a password that slipped into an
// object cannot be written to globalState or .vscode/db4code.json.

const crypto = require('crypto');

const STATE_KEY = 'db4code.connections';
const SSL_MODES = ['disabled', 'preferred', 'required', 'verify-ca', 'verify-full'];
const COLORS = ['', 'red', 'orange', 'yellow', 'green', 'blue', 'purple'];
const SSH_AUTH = ['password', 'key', 'agent'];
const SECRET_KINDS = ['password', 'sshPassword', 'sshPassphrase'];
const DIALECTS = ['mysql', 'postgres'];
const DEFAULT_PORTS = { mysql: 3306, postgres: 5432 };
// VS Code's SecretStorage reads an empty string back as undefined, which would turn a saved empty password (common for
// local root accounts) into "not saved" and prompt on every connect. NUL cannot be part of a MySQL password.
const EMPTY_SECRET = '\u0000';

function newId() {
    return crypto.randomBytes(8).toString('hex');
}

function str(v, def = '') {
    return v == null ? def : String(v);
}

function int(v, def) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : def;
}

/** A clean definition with only known fields and defaults filled in. */
function normalize(c) {
    c = c || {};
    const ssl = c.ssl || {};
    const ssh = c.ssh || {};
    const dialect = DIALECTS.includes(c.dialect) ? c.dialect : 'mysql';
    return {
        id: str(c.id) || newId(),
        name: str(c.name).trim() || `${str(c.user)}@${str(c.host)}`,
        dialect,
        host: str(c.host, 'localhost').trim(),
        port: int(c.port, DEFAULT_PORTS[dialect]),
        user: str(c.user).trim(),
        database: str(c.database).trim(),
        color: COLORS.includes(c.color) ? c.color : '',
        readOnly: Boolean(c.readOnly),
        production: Boolean(c.production),
        schemaFilter: str(c.schemaFilter).trim(),
        // PostgreSQL: which databases the explorer shows (same syntax as the schema filter)
        databaseFilter: str(c.databaseFilter).trim(),
        connectTimeout: int(c.connectTimeout, 10),
        initSql: str(c.initSql),
        savePassword: c.savePassword !== false,
        ssl: {
            mode: SSL_MODES.includes(ssl.mode) ? ssl.mode : 'preferred',
            ca: str(ssl.ca).trim(),
            cert: str(ssl.cert).trim(),
            key: str(ssl.key).trim(),
        },
        ssh: {
            enabled: Boolean(ssh.enabled),
            host: str(ssh.host).trim(),
            port: int(ssh.port, 22),
            user: str(ssh.user).trim(),
            // older definitions have no auth kind: a key file means key authentication
            auth: SSH_AUTH.includes(ssh.auth) ? ssh.auth : (str(ssh.keyFile).trim() ? 'key' : 'password'),
            keyFile: str(ssh.keyFile).trim(),
            savePassword: ssh.savePassword !== false,
        },
        scope: c.scope === 'workspace' ? 'workspace' : 'global',
    };
}

/** List of problems that make a definition unusable; empty when fine. */
function validate(c) {
    const errors = [];
    if (!c.host) {
        errors.push('Host is required.');
    }
    if (!c.user) {
        errors.push('User is required.');
    }
    if (c.port < 1 || c.port > 65535) {
        errors.push('Port must be between 1 and 65535.');
    }
    if (c.ssh.enabled && (!c.ssh.host || !c.ssh.user)) {
        errors.push('SSH tunnel needs a host and a user.');
    }
    if (c.ssh.enabled && c.ssh.auth === 'key' && !c.ssh.keyFile) {
        errors.push('SSH key authentication needs a private key file.');
    }
    return errors;
}

function globToRegex(glob) {
    const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp('^' + esc + '$', 'i');
}

/**
 * Whether a schema passes the connection's schema filter: comma-separated globs, `!` excludes. Empty shows all.
 */
function schemaVisible(filter, schema) {
    const parts = str(filter).split(',').map(s => s.trim()).filter(Boolean);
    if (!parts.length) {
        return true;
    }
    const includes = parts.filter(p => !p.startsWith('!'));
    const excludes = parts.filter(p => p.startsWith('!')).map(p => p.slice(1));
    if (excludes.some(p => globToRegex(p).test(schema))) {
        return false;
    }
    return !includes.length || includes.some(p => globToRegex(p).test(schema));
}

function secretKey(kind, id) {
    return `db4code.${kind}.${id}`;
}

/**
 * Stores definitions in globalState (scope global) or the workspace file (scope workspace), secrets in SecretStorage.
 * @param {{get(k): any, update(k, v): Promise}} globalState
 * @param {{get(k): Promise<string|undefined>, store(k, v): Promise, delete(k): Promise}} secrets
 * @param {{read(): object|null, write(obj): Promise}|null} workspaceFile
 */
class ConnectionStore {
    constructor(globalState, secrets, workspaceFile) {
        this.globalState = globalState;
        this.secrets = secrets;
        this.workspaceFile = workspaceFile;
    }

    globalList() {
        return (this.globalState.get(STATE_KEY) || []).map(normalize).map(c => ({ ...c, scope: 'global' }));
    }

    workspaceList() {
        const data = this.workspaceFile && this.workspaceFile.read();
        const list = data && Array.isArray(data.connections) ? data.connections : [];
        return list.map(normalize).map(c => ({ ...c, scope: 'workspace' }));
    }

    list() {
        return [...this.workspaceList(), ...this.globalList()];
    }

    get(id) {
        return this.list().find(c => c.id === id) || null;
    }

    async save(def, secrets) {
        const c = normalize(def);
        await this.removeDefinition(c.id);
        if (c.scope === 'workspace') {
            if (!this.workspaceFile) {
                throw new Error('Open a folder to store a connection in the workspace.');
            }
            const data = this.workspaceFile.read() || {};
            const list = Array.isArray(data.connections) ? data.connections : [];
            list.push(stripScope(c));
            await this.workspaceFile.write({ ...data, connections: list });
        } else {
            const list = this.globalState.get(STATE_KEY) || [];
            list.push(stripScope(c));
            await this.globalState.update(STATE_KEY, list);
        }
        for (const kind of SECRET_KINDS) {
            if (secrets && secrets[kind] !== undefined) {
                if (secrets[kind] === null) {
                    await this.secrets.delete(secretKey(kind, c.id));
                } else {
                    await this.storeSecret(kind, c.id, secrets[kind]);
                }
            }
        }
        return c;
    }

    async removeDefinition(id) {
        const g = this.globalState.get(STATE_KEY) || [];
        if (g.some(c => c.id === id)) {
            await this.globalState.update(STATE_KEY, g.filter(c => c.id !== id));
        }
        const data = this.workspaceFile && this.workspaceFile.read();
        if (data && Array.isArray(data.connections) && data.connections.some(c => c.id === id)) {
            await this.workspaceFile.write({ ...data, connections: data.connections.filter(c => c.id !== id) });
        }
    }

    async remove(id) {
        await this.removeDefinition(id);
        for (const kind of SECRET_KINDS) {
            await this.secrets.delete(secretKey(kind, id));
        }
    }

    /** The stored secret, '' for a saved empty one, undefined when none is saved. */
    async secret(kind, id) {
        const v = await this.secrets.get(secretKey(kind, id));
        return v === EMPTY_SECRET ? '' : v;
    }

    storeSecret(kind, id, value) {
        if (typeof value !== 'string') {
            throw new TypeError(`${kind} must be a string`);
        }
        return this.secrets.store(secretKey(kind, id), value === '' ? EMPTY_SECRET : value);
    }
}

function stripScope(c) {
    const { scope, ...rest } = c; // eslint-disable-line no-unused-vars
    return rest;
}

// ---------------------------------------------------------------- Database Client import

const MYSQL_TYPES = /^(mysql|mariadb)$/i;
const PG_TYPES = /^(postgres|postgresql|pg)$/i;

/**
 * Connections from a Database Client (`cweijan.vscode-mysql-client2`) export. The format has changed between
 * versions, so this walks the JSON and takes every object that looks like a MySQL/MariaDB connection.
 * @returns {{def: object, password: string|null, sshPassword: string|null, sshPassphrase: string|null}[]}
 */
function parseDatabaseClientConfig(json) {
    const data = typeof json === 'string' ? JSON.parse(json) : json;
    const found = [];
    const seen = new Set();
    const visit = (node, key) => {
        if (!node || typeof node !== 'object' || seen.has(node)) {
            return;
        }
        seen.add(node);
        if (Array.isArray(node)) {
            node.forEach(n => visit(n, key));
            return;
        }
        if (typeof node.host === 'string' &&
            (node.dbType ? MYSQL_TYPES.test(node.dbType) || PG_TYPES.test(node.dbType) : node.port != null)) {
            found.push(fromDatabaseClient(node, key));
            return;
        }
        for (const [k, v] of Object.entries(node)) {
            visit(v, k);
        }
    };
    visit(data, '');
    return found;
}

function fromDatabaseClient(n, key) {
    const ssh = n.ssh && n.usingSSH ? n.ssh : null;
    const sslMode = n.useSSL ? (n.caPath ? 'verify-ca' : 'required') : 'preferred';
    const pg = PG_TYPES.test(String(n.dbType || ''));
    const def = normalize({
        dialect: pg ? 'postgres' : 'mysql',
        name: n.name || (key && !/^[0-9a-f-]{16,}$/i.test(key) ? key : ''),
        host: n.host,
        port: n.port,
        user: n.user || n.username,
        // PostgreSQL: the database; MySQL: the default schema
        database: pg ? n.database || '' : n.database || n.schema || '',
        readOnly: Boolean(n.readonly || n.readOnly),
        connectTimeout: n.connectTimeout
            ? Math.ceil(Number(n.connectTimeout) / (Number(n.connectTimeout) > 300 ? 1000 : 1))
            : 10,
        schemaFilter: pg ? '' : n.includeDatabases || '',
        databaseFilter: pg ? n.includeDatabases || '' : '',
        ssl: { mode: sslMode, ca: n.caPath || '', cert: n.clientCertPath || '', key: n.clientKeyPath || '' },
        ssh: ssh
            ? {
                enabled: true, host: ssh.host, port: ssh.port, user: ssh.username || ssh.user,
                keyFile: ssh.privateKeyPath || '',
            }
            : {},
    });
    return {
        def,
        password: n.password ? String(n.password) : null,
        sshPassword: ssh && ssh.password ? String(ssh.password) : null,
        sshPassphrase: ssh && ssh.passphrase ? String(ssh.passphrase) : null,
    };
}

// ---------------------------------------------------------------- IntelliJ import

function xmlText(s) {
    return String(s).replace(/&(lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-f]+));/gi, (m, name, dec, hex) => {
        if (dec) {
            return String.fromCodePoint(Number(dec));
        }
        if (hex) {
            return String.fromCodePoint(parseInt(hex, 16));
        }
        return { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[name.toLowerCase()];
    });
}

/** `<data-source>` elements: attributes and the text of their direct child tags. A tolerant reader, no XML parser. */
function dataSources(xml) {
    const out = [];
    const re = /<data-source\b([^>]*)>([\s\S]*?)<\/data-source>/g;
    let m;
    while ((m = re.exec(String(xml || '')))) {
        const body = m[2];
        const attrs = {};
        for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) {
            attrs[a[1]] = xmlText(a[2]);
        }
        const tag = name => {
            const t = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
            return t ? xmlText(t[1]).trim() : '';
        };
        const schemas = [...body.matchAll(/<node kind="schema"([^>]*)\/?>/g)]
            .map(n => /qname="([^"]*)"/.exec(n[1])).filter(Boolean).map(q => xmlText(q[1]));
        out.push({ attrs, tag, schemas });
    }
    return out;
}

const PG_SSL = { disable: 'disabled', allow: 'preferred', prefer: 'preferred', require: 'required',
    'verify-ca': 'verify-ca', 'verify-full': 'verify-full' };
const JDBC_SSL = { DISABLED: 'disabled', PREFERRED: 'preferred', REQUIRED: 'required', VERIFY_CA: 'verify-ca',
    VERIFY_IDENTITY: 'verify-full' };

/**
 * MySQL / MariaDB / PostgreSQL connections from IntelliJ's `.idea/dataSources.xml` (host, port, schema from the JDBC
 * URL) and `dataSources.local.xml` (user name, introspected schemas). Passwords are not in these files; they are
 * asked for on the first connect.
 * @returns {object[]} definitions
 */
function parseIntellijDataSources(xml, localXml) {
    const local = new Map(dataSources(localXml).map(d => [d.attrs.uuid, d]));
    const out = [];
    for (const d of dataSources(xml)) {
        const url = /^jdbc:(mysql|mariadb|postgresql):\/\/([^/?,]+)(?:[^/?]*)(?:\/([^?]*))?(?:\?(.*))?$/i
            .exec(d.tag('jdbc-url'));
        if (!url) {
            continue;
        }
        const [hostPart, portPart] = url[2].startsWith('[') ? [url[2].slice(1, url[2].indexOf(']')),
            url[2].split(']:')[1]] : url[2].split(':');
        const params = new URLSearchParams(url[4] || '');
        const get = k => [...params.entries()].find(([n]) => n.toLowerCase() === k.toLowerCase());
        const pg = url[1].toLowerCase() === 'postgresql';
        const sslMode = pg ? get('sslmode') && PG_SSL[get('sslmode')[1].toLowerCase()]
            : get('sslMode') && JDBC_SSL[get('sslMode')[1].toUpperCase()];
        const useSsl = get('useSSL') || get('requireSSL') || get('ssl');
        const l = local.get(d.attrs.uuid);
        out.push(normalize({
            dialect: pg ? 'postgres' : 'mysql',
            name: d.attrs.name,
            host: hostPart,
            port: portPart || (pg ? 5432 : 3306),
            database: decodeURIComponent(url[3] || ''),
            user: (l && l.tag('user-name')) || (get('user') ? get('user')[1] : ''),
            ssl: { mode: sslMode || (useSsl && useSsl[1] === 'true' ? 'required' : 'preferred') },
            // PostgreSQL schemas are listed per database there; not taken over
            schemaFilter: l && !pg ? l.schemas.join(', ') : '',
        }));
    }
    return out;
}

module.exports = {
    parseIntellijDataSources,
    SSH_AUTH,
    ConnectionStore,
    normalize,
    validate,
    schemaVisible,
    parseDatabaseClientConfig,
    SSL_MODES,
    COLORS,
    STATE_KEY,
    DIALECTS,
    DEFAULT_PORTS,
};
