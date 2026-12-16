'use strict';
// Activation, commands, providers and status bar. Database work happens in the plain-Node modules; this file only
// connects them to VS Code.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
    ConnectionStore, parseDatabaseClientConfig, parseIntellijDataSources, schemaVisible,
} = require('./connections');
const { FORMATS: EXPORT_FORMATS, EXTENSIONS, createWriter } = require('./export/writers');
const { Output, ENCODINGS } = require('./export/output');
const { exportQuery } = require('./export/run');
const { dumpSchema, findDumpTool, runDumpTool } = require('./export/dump');
const { runSqlFile } = require('./sqlfile');
const { openCsvImport } = require('./csv-import-panel');
const { getDialect } = require('./dialect');
const { Session } = require('./session');
const { MetadataCache } = require('./metadata');
const { History } = require('./history');
const { split, statementAt } = require('./splitter');
const { tokenize } = require('./tokenizer');
const { runStatements, fetchPage, firstLine } = require('./runner');
const { ExplorerProvider } = require('./explorer');
const { ResultsView } = require('./results-view');
const { openConnectionPanel } = require('./connection-panel');
const { BlobStore } = require('./values');
const { describeValue, hexDump } = require('./value-content');
const { FORMATS, formatCopy } = require('./copy-formats');
const { findParams, paramNames, substitute } = require('./params');
const { SqlLanguage } = require('./language');
const { openDesigner } = require('./designer');
const { rowIdentity, planChanges, previewText, submitPlan, summarize } = require('./editing');
const { sourceTable, resultEditInfo } = require('./result-edits');
const { openDiagram, VIRTUAL_KEY } = require('./erd');
const { referencedTargets, referencingTargets, matchValues, rowOfTable } = require('./navigation');
const { openTableEditor, activeTableEditor, tableEditorsOf, VIEW_TYPE: TABLE_VIEW } = require('./table-editor');

const BINDINGS_KEY = 'db4code.bindings';
const PARAMS_KEY = 'db4code.paramValues';
const HOST_KEYS_KEY = 'db4code.sshHostKeys';
const EXPORT_KEY = 'db4code.exportOptions';
const DDL_SCHEME = 'db4code-ddl';
const VALUE_SCHEME = 'db4code-value';
const DDL_KINDS = new Set(['create', 'alter', 'drop', 'rename', 'truncate']);
const MAX_LENSES = 300;
const OTHER_CONNECTION = Symbol('other connection');

let ext = null;

function config() {
    const c = vscode.workspace.getConfiguration('db4code');
    return {
        resultLimit: c.get('resultLimit', 500),
        pageSize: Math.max(1, c.get('pageSize', 500)),
        confirmDmlWithoutWhere: c.get('confirmDmlWithoutWhere', true),
        historyMax: c.get('history.maxEntries', 5000),
        log: c.get('log', 'statements'),
        nullDisplay: c.get('nullDisplay', '<null>'),
        keywordCase: c.get('keywordCase', 'upper'),
    };
}

function workspaceFile() {
    const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    if (!folder || folder.uri.scheme !== 'file') {
        return null;
    }
    const file = path.join(folder.uri.fsPath, '.vscode', 'db4code.json');
    return {
        file,
        read() {
            try {
                return JSON.parse(fs.readFileSync(file, 'utf8'));
            } catch (err) {
                if (err.code !== 'ENOENT') {
                    ext.log(`Cannot read ${file}: ${err.message}`);
                }
                return null;
            }
        },
        async write(obj) {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(obj, null, 4) + '\n');
        },
    };
}

class Extension {
    constructor(context) {
        this.context = context;
        this.extensionUri = context.extensionUri;
        this.config = config;
        this.output = vscode.window.createOutputChannel('DB4Code');
        this.wsFile = workspaceFile();
        this.store = new ConnectionStore(context.globalState, context.secrets, this.wsFile);
        this.lives = new Map(); // connection id (PostgreSQL: id + NUL + database) -> { def, session, meta }
        this.history = new History(path.join(context.globalStorageUri.fsPath, 'history.json'),
            { max: config().historyMax });
        this.lastRunUri = null;
        this.running = new Set(); // console keys with a running statement
        this.lensEmitter = new vscode.EventEmitter();
        this.decorationEmitter = new vscode.EventEmitter();
        this.explorer = new ExplorerProvider({
            connections: () => this.store.list(),
            live: (id, database) => this.live(id, database),
        });
        this.results = new ResultsView(context.extensionUri, msg => this.onResultsMessage(msg).catch(err => {
            if (!(err && err.userCancelled)) {
                vscode.window.showErrorMessage(String(err && err.message || err));
            }
        }));
        this.results.settings = { nullDisplay: config().nullDisplay };
        this.refreshTimer = null;
        this.blobs = new BlobStore();
        this.valueDocs = new Map(); // value document URI -> text
        this.valueCount = 0;
        this.copyRequests = 0;
        this.copyWaiters = new Map(); // 'ready:<id>' / 'copied' -> resolve
    }

    log(line) {
        if (config().log !== 'off') {
            this.output.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`);
        }
    }

    // ---------------------------------------------------------------- connections

    /**
     * Session and metadata of a connection. With a database level (PostgreSQL) each database has its own; the one
     * of the connection's default database is the main session, which holds password and SSH tunnel for the others.
     */
    live(id, database) {
        const def = this.store.get(id);
        if (!def) {
            throw new Error('Connection not found. It may have been deleted.');
        }
        const dialect = getDialect(def.dialect);
        const { key, db } = this.liveKey(def, database);
        let l = this.lives.get(key);
        if (!l) {
            const parent = key !== id ? this.live(id).session : undefined;
            const session = new Session(def, dialect, {
                database: db,
                parent,
                secret: kind => this.store.secret(kind, id),
                askPassword: d => this.askPassword(d),
                askSecret: (kind, d) => this.askSshSecret(kind, d),
                verifyHostKey: (d, fp) => this.verifyHostKey(d, fp),
                log: line => this.log(line),
            });
            session.on('status', () => {
                this.scheduleTreeRefresh();
                this.updateStatusBar();
            });
            session.on('tx', () => this.updateStatusBar());
            session.on('txLost', (key, n) => {
                vscode.window.showWarningMessage(`The connection of "${path.basename(vscode.Uri.parse(key).path)}" ` +
                    `was lost. The server rolled back ${n} uncommitted statement${n === 1 ? '' : 's'}.`);
            });
            l = { def, session, meta: new MetadataCache(dialect, () => session.metaDb()) };
            this.lives.set(key, l);
        }
        return l;
    }

    /** Key of `lives` and the database a session is for (undefined without a database level). */
    liveKey(def, database) {
        const dialect = getDialect(def.dialect);
        if (!dialect.hasDatabases) {
            return { key: def.id, db: undefined };
        }
        const main = def.database || dialect.defaultDatabase;
        const db = database || main;
        return { key: db === main ? def.id : `${def.id}\0${db}`, db };
    }

    /** The live session of a console binding if it exists; never creates one. */
    peekLive(b) {
        const def = b && this.store.get(b.connectionId);
        return def ? this.lives.get(this.liveKey(def, b.database).key) || null : null;
    }

    /** `live` for a definition, which for PostgreSQL carries the database it is about (see `scoped`). */
    liveOf(def) {
        return this.live(def.id, def.database);
    }

    /**
     * A definition as panels and commands get it: for a dialect with databases, `database` is the one they work on,
     * so `liveOf(def)` finds its session.
     */
    scoped(def, database) {
        return def && database && getDialect(def.dialect).hasDatabases ? { ...def, database } : def;
    }

    /** Every live session of a connection: the main one and those of its other databases. */
    livesOf(id) {
        return [...this.lives.entries()].filter(([k]) => k === id || k.startsWith(id + '\0')).map(([, l]) => l);
    }

    async dropLive(id) {
        for (const [k, l] of [...this.lives.entries()]) {
            if (k === id || k.startsWith(id + '\0')) {
                this.lives.delete(k);
                await l.session.disconnect().catch(() => {});
            }
        }
    }

    async askPassword(def) {
        const pw = await vscode.window.showInputBox({
            password: true,
            ignoreFocusOut: true,
            title: `Connect to "${def.name}"`,
            prompt: `Password for ${def.user}@${def.host}`,
        });
        if (pw !== undefined && def.savePassword) {
            await this.store.storeSecret('password', def.id, pw);
        }
        return pw;
    }

    async askSshSecret(kind, def) {
        const v = await vscode.window.showInputBox({
            password: true,
            ignoreFocusOut: true,
            title: `SSH tunnel of "${def.name}"`,
            prompt: kind === 'sshPassphrase' ? `Passphrase of ${def.ssh.keyFile}`
                : `SSH password for ${def.ssh.user}@${def.ssh.host}`,
        });
        if (v !== undefined && def.ssh.savePassword && this.store.get(def.id)) {
            await this.store.storeSecret(kind, def.id, v);
        }
        return v;
    }

    /**
     * Trust on first use: the first fingerprint of an SSH server is shown and kept after the user accepts it; a
     * different one later is shown as a warning and refused unless accepted again.
     */
    async verifyHostKey(def, fp) {
        const key = `${def.ssh.host}:${def.ssh.port}`;
        const known = this.context.globalState.get(HOST_KEYS_KEY) || {};
        if (known[key] === fp) {
            return true;
        }
        const changed = known[key] !== undefined;
        const pick = await vscode.window.showWarningMessage(
            changed ? `The SSH host key of ${key} has changed.` : `First connection to the SSH server ${key}.`,
            {
                modal: true,
                detail: changed
                    ? `Known: ${known[key]}\nNow: ${fp}\n\nUnless the server was set up again, someone may be ` +
                      'intercepting the connection.'
                    : `Host key fingerprint:\n${fp}\n\nCompare it with the server's ` +
                      '(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub) before trusting it.',
            },
            changed ? 'Trust New Key' : 'Trust');
        if (!pick) {
            return false;
        }
        await this.context.globalState.update(HOST_KEYS_KEY, { ...known, [key]: fp });
        return true;
    }

    scheduleTreeRefresh() {
        if (!this.refreshTimer) {
            this.refreshTimer = setTimeout(() => {
                this.refreshTimer = null;
                this.explorer.refresh();
            }, 50);
        }
    }

    async connectionsChanged(id) {
        if (id) {
            await this.dropLive(id);
        }
        this.explorer.refresh();
        this.decorationEmitter.fire(undefined);
        this.lensEmitter.fire();
        this.updateStatusBar();
    }

    async pickConnection(placeHolder) {
        const defs = this.store.list();
        if (!defs.length) {
            const add = await vscode.window.showInformationMessage('No connections yet.', 'Add Connection');
            if (add) {
                vscode.commands.executeCommand('db4code.addConnection');
            }
            return null;
        }
        const pick = await vscode.window.showQuickPick(defs.map(d => ({
            label: d.name, description: `${d.user}@${d.host}:${d.port}`, def: d,
        })), { placeHolder });
        return pick ? pick.def : null;
    }

    // ---------------------------------------------------------------- bindings

    bindings() {
        return this.context.globalState.get(BINDINGS_KEY) || {};
    }

    binding(uri) {
        const b = this.bindings()[uri.toString()];
        return b && this.store.get(b.connectionId) ? b : null;
    }

    async setBinding(uri, b) {
        const all = { ...this.bindings() };
        if (b) {
            all[uri.toString()] = b;
        } else {
            delete all[uri.toString()];
        }
        await this.context.globalState.update(BINDINGS_KEY, all);
        this.lensEmitter.fire();
        this.decorationEmitter.fire(uri);
        this.updateStatusBar();
    }

    /**
     * Lets the user choose connection and schema for a file. A bound file starts with the schemas of its connection
     * (changing the schema is the common case); "Other connection…" picks a different one.
     */
    async chooseBinding(uri) {
        const current = this.binding(uri);
        let def = current ? this.store.get(current.connectionId) : null;
        let target;
        if (def) {
            target = await this.pickTarget(def, { otherConnection: true, current });
            if (target === OTHER_CONNECTION) {
                def = null;
            }
        }
        if (!def) {
            def = await this.pickConnection('Connection for this file');
            if (!def) {
                return null;
            }
            target = await this.pickTarget(def);
        }
        if (!target) {
            return null;
        }
        const b = { connectionId: def.id, schema: target.schema };
        if (target.database) {
            b.database = target.database;
        }
        await this.setBinding(uri, b);
        return b;
    }

    /**
     * Where to run: `{ database, schema }` (database only for dialects with databases), undefined when cancelled,
     * OTHER_CONNECTION when offered and chosen. PostgreSQL asks for the database first, then the schema.
     * @param {{otherConnection?: boolean, current?: {database?: string, schema?: string}}} [opts]
     */
    async pickTarget(def, opts = {}) {
        const cur = opts.current || {};
        let database;
        if (getDialect(def.dialect).hasDatabases) {
            database = await this.pickDatabase(def, { otherConnection: opts.otherConnection, current: cur.database });
            if (database === undefined || database === OTHER_CONNECTION) {
                return database;
            }
            def = this.scoped(def, database);
        }
        const schema = await this.pickSchema(def, {
            otherConnection: opts.otherConnection && database === undefined,
            current: database === undefined || database === cur.database ? cur.schema : undefined,
        });
        if (schema === undefined || schema === OTHER_CONNECTION) {
            return schema;
        }
        return { database, schema };
    }

    /** Connects with a progress note; false (after showing why) when it fails. */
    async connectFor(def) {
        const { session } = this.liveOf(def);
        // connect first: a password prompt would replace (and cancel) an open quick pick
        try {
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: `Connecting to ${def.name}` },
                () => session.connect());
            return true;
        } catch (err) {
            if (!err || !err.userCancelled) {
                const reason = session.dialect.describeError(err).message;
                vscode.window.showErrorMessage(`Cannot connect to "${def.name}": ${reason}`);
            }
            return false;
        }
    }

    /** A database of a PostgreSQL connection; undefined when cancelled. */
    async pickDatabase(def, opts = {}) {
        if (!await this.connectFor(def)) {
            return undefined;
        }
        const { meta, session } = this.live(def.id);
        const top = opts.otherConnection
            ? [{ label: '$(plug) Other connection…', database: OTHER_CONNECTION },
                { label: '', kind: vscode.QuickPickItemKind.Separator }]
            : [];
        let list;
        try {
            list = (await meta.databases()).filter(d => schemaVisible(def.databaseFilter, d.name) ||
                d.name === session.database);
        } catch (err) {
            vscode.window.showErrorMessage(session.dialect.describeError(err).message);
            return undefined;
        }
        const items = list.map(d => ({
            label: d.name, database: d.name,
            description: [d.name === session.database ? 'default' : '', d.name === opts.current ? 'current' : '']
                .filter(Boolean).join(', '),
        }));
        const pick = await vscode.window.showQuickPick([...top, ...items], {
            placeHolder: `Database on "${def.name}"`,
        });
        return pick ? pick.database : undefined;
    }

    /**
     * Schema chosen by the user; '' for the connection's default, undefined when cancelled, OTHER_CONNECTION when
     * `opts.otherConnection` offered that and it was chosen.
     */
    async pickSchema(def, opts = {}) {
        const { meta, session } = this.liveOf(def);
        if (!await this.connectFor(def)) {
            return undefined;
        }
        // MySQL: the connection's default schema; PostgreSQL: the server's search_path
        const defaultSchema = session.hasDatabases ? '' : def.database;
        const items = vscode.window.createQuickPick();
        items.placeholder = `Schema on "${def.name}"`;
        items.busy = true;
        const top = opts.otherConnection
            ? [{ label: '$(plug) Other connection…', schema: OTHER_CONNECTION },
                { label: '', kind: vscode.QuickPickItemKind.Separator }]
            : [];
        const describe = name => [name === defaultSchema ? 'default' : '', name === opts.current ? 'current' : '']
            .filter(Boolean).join(', ');
        const fallback = { label: defaultSchema || (session.hasDatabases ? '(search_path)' : '(none)'),
            description: 'default', schema: defaultSchema || '' };
        items.items = [...top, fallback];
        items.show();
        meta.schemas().then(list => {
            const schemas = list.filter(s => schemaVisible(def.schemaFilter, s.name))
                .map(s => ({ label: s.name, description: describe(s.name), schema: s.name }));
            items.items = [...top, ...(session.hasDatabases ? [fallback] : []), ...schemas];
            const cur = schemas.find(s => s.schema === opts.current);
            if (cur) {
                items.activeItems = [cur];
            }
            items.busy = false;
        }, err => {
            items.busy = false;
            items.placeholder = session.dialect.describeError(err).message;
        });
        return new Promise(resolve => {
            let done = false;
            items.onDidAccept(() => {
                done = true;
                const sel = items.selectedItems[0];
                items.hide();
                resolve(sel ? sel.schema : undefined);
            });
            items.onDidHide(() => {
                items.dispose();
                if (!done) {
                    resolve(undefined);
                }
            });
        });
    }

    // ---------------------------------------------------------------- consoles

    async newConsole(def, schema, content) {
        const base = vscode.Uri.joinPath(this.context.globalStorageUri, 'consoles',
            `${def.name.replace(/[^\w.-]+/g, '_')}-${def.id.slice(0, 6)}`);
        fs.mkdirSync(base.fsPath, { recursive: true });
        let n = 0;
        let file;
        do {
            file = path.join(base.fsPath, n === 0 ? 'console.sql' : `console_${n}.sql`);
            n++;
        } while (fs.existsSync(file));
        fs.writeFileSync(file, content || '');
        const uri = vscode.Uri.file(file);
        const hasDatabases = getDialect(def.dialect).hasDatabases;
        const b = { connectionId: def.id, schema: schema || (hasDatabases ? '' : def.database) || '' };
        if (hasDatabases) {
            b.database = def.database || getDialect(def.dialect).defaultDatabase;
        }
        await this.setBinding(uri, b);
        const doc = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(doc);
        const end = doc.positionAt(doc.getText().length);
        editor.selection = new vscode.Selection(end, end);
        return editor;
    }

    /**
     * Runs from an editor. `mode`: 'statement' (cursor or selection), 'script' (all, or the selection), 'explain'
     * (the plan as a tree), 'explainRaw' (EXPLAIN as a grid).
     * `offset` picks a statement (CodeLens) instead of the cursor.
     */
    async run(editor, mode, offset) {
        const doc = editor.document;
        const key = doc.uri.toString();
        let b = this.binding(doc.uri);
        if (!b) {
            b = await this.chooseBinding(doc.uri);
            if (!b) {
                return;
            }
        }
        const l = this.live(b.connectionId, b.database);
        if (this.running.has(key)) {
            vscode.window.showWarningMessage('A statement is still running in this console. Stop it first.');
            return;
        }
        const lex = l.session.dialect.lex;
        let statements;
        const sel = editor.selection;
        if (offset === undefined && !sel.isEmpty) {
            const start = doc.offsetAt(sel.start);
            const parts = split(doc.getText(sel), lex).map(s => ({ ...s, start: s.start + start, end: s.end + start,
                line: s.line + sel.start.line }));
            statements = parts; // a selection runs every statement in it, as in IntelliJ
        } else {
            const text = doc.getText();
            const all = split(text, lex);
            if (mode === 'script') {
                statements = all;
            } else {
                const s = statementAt(all, offset !== undefined ? offset : doc.offsetAt(sel.active), text);
                statements = s ? [s] : [];
            }
        }
        if (!statements.length) {
            vscode.window.setStatusBarMessage('No statement at the cursor.', 3000);
            return;
        }
        statements = await this.fillParams(key, statements, lex);
        if (!statements || !(await this.dropEditsOk())) {
            return;
        }

        this.lastRunUri = doc.uri;
        this.setRunning(key, true);
        await this.results.reveal();
        this.results.post({ type: 'run-start' });
        const settings = config();
        let ddl = false;
        try {
            await runStatements({
                session: l.session,
                key,
                schema: b.schema || undefined,
                statements,
                explain: mode === 'explain' ? 'plan' : mode === 'explainRaw' ? 'raw' : false,
                settings,
                blobs: this.blobs,
                confirm: async (message, action) =>
                    (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action,
                emit: e => {
                    if (e.type === 'message') {
                        e.time = new Date().toLocaleTimeString();
                        e.uri = key;
                        if (e.sql && DDL_KINDS.has(l.session.dialect.statementKind(tokenize(e.sql, lex)))) {
                            ddl = true;
                        }
                    }
                    this.results.post(e);
                    if (e.type === 'result-start') {
                        // how to load this result again: same console, same statement
                        this.results.store.get(e.resultId).spec = {
                            uri: key, connectionId: b.connectionId, database: b.database, schema: b.schema || undefined,
                            sql: e.sql,
                            orderBy: [], where: '',
                        };
                        if (e.sortable) {
                            this.checkEditable(e.resultId, l, e.columns).catch(err =>
                                this.log(`Editability of a result: ${err && err.message}`));
                        }
                    }
                },
                record: e => {
                    if (settings.historyMax > 0) {
                        this.history.max = settings.historyMax;
                        this.history.add({ ...e, connectionId: b.connectionId, database: b.database,
                            schema: b.schema });
                    }
                },
                onSchema: schema => {
                    this.setBinding(doc.uri, { ...b, schema });
                },
                logSql: (sql, ms) => {
                    if (settings.log !== 'off') {
                        const text = settings.log === 'all' ? sql : firstLine(sql);
                        this.log(`${l.def.name} (${ms} ms): ${text}`);
                    }
                },
            });
        } finally {
            this.setRunning(key, false);
            this.results.post({ type: 'run-end' });
            if (ddl) {
                l.meta.invalidate();
                this.explorer.refresh();
            }
        }
    }

    /**
     * Asks for the values of `:name` / `?` placeholders and returns the statements with the values put in, or null
     * when the user cancels. Values are remembered per console.
     */
    async fillParams(key, statements, lex) {
        const found = statements.map(s => findParams(s.text, lex));
        const names = paramNames(found);
        if (!names.length) {
            return statements;
        }
        const all = this.context.globalState.get(PARAMS_KEY) || {};
        const last = all[key] || {};
        const values = {};
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            const v = await vscode.window.showInputBox({
                title: `Parameter ${name}${names.length > 1 ? ` (${i + 1} of ${names.length})` : ''}`,
                prompt: 'Value as SQL, for example 42, \'text\', NULL or NOW()',
                value: last[name] ?? '',
                ignoreFocusOut: true,
                validateInput: s => (s.trim() ? null : 'Enter a value (NULL for none).'),
            });
            if (v === undefined) {
                return null;
            }
            values[name] = v.trim();
        }
        await this.context.globalState.update(PARAMS_KEY, { ...all, [key]: { ...last, ...values } });
        return statements.map((s, i) => (found[i].length ? { ...s, text: substitute(s.text, found[i], values) } : s));
    }

    setRunning(key, on) {
        if (on) {
            this.running.add(key);
        } else {
            this.running.delete(key);
        }
        this.updateStatusBar();
    }

    async cancel() {
        const editor = vscode.window.activeTextEditor;
        const uri = editor && this.running.has(editor.document.uri.toString()) ? editor.document.uri : this.lastRunUri;
        if (!uri || !this.running.has(uri.toString())) {
            return;
        }
        const b = this.binding(uri);
        if (!b) {
            return;
        }
        try {
            await this.live(b.connectionId, b.database).session.cancel(uri.toString());
        } catch (err) {
            const reason = this.live(b.connectionId, b.database).session.dialect.describeError(err).message;
            vscode.window.showErrorMessage(`Cancel failed: ${reason}`);
        }
    }

    /**
     * Loads a result again on its console's connection: the next page (`append`), or the first page with a new sort
     * or filter.
     */
    async refetch(resultId, append, orderBy, where) {
        const r = this.results.store.get(resultId);
        if (!r || !r.spec) {
            return;
        }
        const spec = r.spec;
        if (this.running.has(spec.uri)) {
            vscode.window.showWarningMessage('A statement is still running in this console. Stop it first.');
            return;
        }
        if (!this.store.get(spec.connectionId)) {
            vscode.window.showWarningMessage('The connection of this result no longer exists.');
            return;
        }
        const l = this.live(spec.connectionId, spec.database);
        const settings = config();
        if (!append) {
            spec.orderBy = orderBy || [];
            spec.where = where || '';
        }
        this.lastRunUri = vscode.Uri.parse(spec.uri);
        this.setRunning(spec.uri, true);
        this.results.post({ type: 'fetch-start', resultId });
        try {
            await fetchPage({
                session: l.session,
                key: spec.uri,
                schema: spec.schema,
                resultId,
                sql: spec.sql,
                offset: append ? r.rowCount || 0 : 0,
                orderBy: spec.orderBy,
                where: spec.where,
                settings,
                blobs: this.blobs,
                emit: e => {
                    if (e.type === 'message') {
                        e.time = new Date().toLocaleTimeString();
                    }
                    this.results.post(e);
                },
                logSql: (sql, ms) => {
                    if (settings.log !== 'off') {
                        this.log(`${l.def.name} (${ms} ms): ${settings.log === 'all' ? sql : firstLine(sql)}`);
                    }
                },
            });
        } finally {
            this.setRunning(spec.uri, false);
            this.results.post({ type: 'run-end' });
        }
    }

    // ---------------------------------------------------------------- editing results in place

    /** Asks before a new run drops result tabs that hold pending changes. */
    async dropEditsOk() {
        const list = this.results.store.unpinnedWithChanges();
        if (!list.length) {
            return true;
        }
        const n = list.reduce((sum, r) => sum + r.pending, 0);
        const go = await vscode.window.showWarningMessage(
            `Discard ${n} pending change${n === 1 ? '' : 's'} in the results?`,
            { modal: true, detail: 'A new run replaces the result tabs that are not pinned. Submit the changes or ' +
                'pin the tab to keep them.' }, 'Discard');
        return go === 'Discard';
    }

    /**
     * Tells the results view whether a result can be edited in place: a plain SELECT of one table whose key columns
     * it includes. Results of several tables, or computed only, get nothing.
     */
    async checkEditable(resultId, l, columns) {
        const source = sourceTable(columns);
        if (!source || !source.schema) {
            return;
        }
        const [tableColumns, indexes, tables] = await Promise.all([
            l.meta.forTable(source.schema, source.table, 'columns'),
            l.meta.forTable(source.schema, source.table, 'indexes'),
            l.meta.level(source.schema, 'tables'),
        ]);
        const t = tables.find(x => x.name === source.table);
        const info = resultEditInfo({
            columns, source, tableColumns, indexes, dialect: l.session.dialect,
            isView: Boolean(t && t.kind === 'view'),
            readOnlyReason: l.def.readOnly ? `Read-only: "${l.def.name}" is a read-only connection.` : '',
        });
        if (!this.results.store.get(resultId)) {
            return; // the tab was closed or replaced meanwhile
        }
        this.results.post({ type: 'result-editable', resultId, edit: info });
    }

    /** Full bytes of a byte cell: from its preview when complete, else from the BlobStore. */
    resolveBytes(cell) {
        if (typeof cell.hex === 'string' && cell.hex.length === cell.size * 2) {
            return Buffer.from(cell.hex, 'hex');
        }
        return cell.ref ? this.blobs.get(cell.ref) : null;
    }

    /** Checks the pending changes of a result and shows the statements they turn into. */
    prepareResultEdits(msg) {
        const r = this.results.store.get(msg.resultId);
        if (!r || !r.edit || !r.edit.editable || !r.spec || !msg.changes || !msg.changes.length) {
            return;
        }
        const def = this.store.get(r.spec.connectionId);
        if (!def) {
            vscode.window.showWarningMessage('The connection of this result no longer exists.');
            return;
        }
        const d = this.live(r.spec.connectionId, r.spec.database).session.dialect;
        const plan = planChanges({
            dialect: d, schema: r.edit.schema, table: r.edit.table, columns: r.edit.columns, key: r.edit.keyCols,
            changes: msg.changes, resolveBytes: cell => this.resolveBytes(cell),
        });
        if (plan.errors.length) {
            this.results.request({ type: 'invalid', resultId: r.id, errors: plan.errors });
            return;
        }
        r.plan = { id: (r.plan ? r.plan.id : 0) + 1, statements: plan.statements,
            text: previewText(plan.statements, d), summary: summarize(msg.changes) };
        this.results.request({ type: 'preview', resultId: r.id, id: r.plan.id, text: r.plan.text,
            summary: r.plan.summary, count: plan.statements.length, title: r.edit.title, connection: def.name,
            production: def.production });
    }

    /**
     * Runs the previewed statements in one transaction on a connection of their own (an open transaction of the
     * console stays apart), then loads the result again.
     */
    async submitResultEdits(msg) {
        const r = this.results.store.get(msg.resultId);
        if (!r || !r.plan || r.plan.id !== msg.id || !r.spec) {
            return;
        }
        const plan = r.plan;
        r.plan = null;
        const l = this.live(r.spec.connectionId, r.spec.database);
        const key = `${r.spec.uri}#edits`;
        let res;
        try {
            res = await submitPlan({ session: l.session, key, statements: plan.statements,
                logSql: (sql, ms) => {
                    if (config().log !== 'off') {
                        this.log(`${l.def.name} (${ms} ms): ${config().log === 'all' ? sql : firstLine(sql)}`);
                    }
                } });
        } finally {
            await l.session.closeConsole(key).catch(() => {});
        }
        if (!res.ok) {
            this.results.request({ type: 'submitFailed', resultId: r.id, rowId: res.rowId, message: res.message });
            return;
        }
        this.results.store.setPending(r.id, 0);
        this.results.request({ type: 'submitted', resultId: r.id, summary: plan.summary });
        vscode.window.setStatusBarMessage(`Submitted to ${r.edit.title}: ${plan.summary}.`, 4000);
        await this.refetch(r.id, false, r.spec.orderBy, r.spec.where);
    }

    /** Follows a foreign key from a row of a console result (its columns name their table). */
    async followKeyFromResult(msg) {
        const r = this.results.store.get(msg.resultId);
        if (!r || !r.spec) {
            return;
        }
        const columns = r.events[0].columns || [];
        const row = rowOfTable(columns, msg.row, msg.col);
        if (!row) {
            vscode.window.showInformationMessage('This column is computed by the query; it has no table to follow.');
            return;
        }
        const def = this.scoped(this.store.get(r.spec.connectionId), r.spec.database);
        if (!def) {
            return;
        }
        const schema = row.schema || r.spec.schema || def.database;
        await this.followKey({ def, schema, table: row.table, column: row.column, values: row.values,
            direction: msg.direction });
    }

    /** Formats cells a webview selected and puts them on the clipboard through that webview. */
    async copyAs(msg, target = this.results) {
        const r = msg.resultId ? this.results.store.get(msg.resultId) : null;
        const def = target.def || (r && r.spec ? this.store.get(r.spec.connectionId) : null);
        const dialect = getDialect(def ? def.dialect : undefined);
        // bytes: the webview only has a preview, the host has the full value (while it is in memory)
        const rows = msg.rows.map(row => row.map(c => {
            if (c && typeof c === 'object' && c.ref) {
                const buf = this.blobs.get(c.ref);
                return buf ? { ...c, hex: buf.toString('hex') } : c;
            }
            return c;
        }));
        const text = formatCopy(msg.format, msg.columns, rows, dialect);
        await this.copyThroughWebview(text, target);
        const n = rows.length;
        vscode.window.setStatusBarMessage(`Copied ${n} row${n === 1 ? '' : 's'} as ${FORMATS[msg.format]}.`, 3000);
    }

    /**
     * Puts text on the clipboard through the results webview's native copy event (the same path as copying in an
     * editor); `vscode.env.clipboard` did not reach the system clipboard on Wayland. Falls back to it when the
     * webview does not answer.
     */
    async copyThroughWebview(text, target = this.results) {
        const requestId = String(++this.copyRequests);
        const ready = new Promise(resolve => {
            this.copyWaiters.set('ready:' + requestId, resolve);
            setTimeout(() => resolve(false), 1000);
        });
        target.request({ type: 'copyText', text, requestId });
        const copied = new Promise(resolve => {
            this.copyWaiters.set('copied', resolve);
            setTimeout(() => resolve(false), 1000);
        });
        if (await ready) {
            await vscode.commands.executeCommand('editor.action.clipboardCopyAction');
        }
        const ok = await copied;
        this.copyWaiters.delete('ready:' + requestId);
        this.copyWaiters.delete('copied');
        if (!ok) {
            await vscode.env.clipboard.writeText(text);
        }
    }

    /** A webview answered a copy request (`copyReady`) or filled the clipboard (`copied`). */
    copyAnswered(msg) {
        const key = msg.type === 'copied' ? 'copied' : 'ready:' + msg.requestId;
        const resolve = this.copyWaiters.get(key);
        if (resolve) {
            resolve(true);
        } else if (msg.type === 'copied') {
            vscode.window.setStatusBarMessage('Copied.', 2000);
        }
    }

    /**
     * Opens a cell value: text and JSON in a read-only editor, bytes as an image, a hex dump or a file. `onLoad`
     * (table editor) adds "Load from File…" for NULL and byte values.
     */
    async openValue(cell, column, row, onLoad) {
        const v = describeValue(cell, column, row);
        const load = onLoad ? [{ label: 'Load from File…', id: 'load' }] : [];
        if (v.kind === 'null') {
            if (!onLoad) {
                vscode.window.setStatusBarMessage('The value is NULL.', 3000);
            } else if (await vscode.window.showQuickPick(load, { placeHolder: 'The value is NULL' })) {
                await onLoad();
            }
            return;
        }
        if (v.kind === 'text') {
            await this.showValueText(v.name, v.text, v.language);
            return;
        }
        const buf = v.ref ? this.blobs.get(v.ref) : null;
        if (!buf && !onLoad) {
            vscode.window.showWarningMessage('The full value is no longer in memory. Run the statement again.');
            return;
        }
        const items = buf ? [
            ...(v.mime ? [{ label: 'Open Image', id: 'image' }] : []),
            { label: 'Save to File…', id: 'save' },
            { label: 'Open as Hex', id: 'hex' },
            { label: 'Open as Text (UTF-8)', id: 'text' },
            ...load,
        ] : load;
        const pick = await vscode.window.showQuickPick(items,
            { placeHolder: `${v.name} (${buf ? buf.length : v.size} bytes)` });
        if (!pick) {
            return;
        }
        if (pick.id === 'load') {
            await onLoad();
        } else if (pick.id === 'hex') {
            await this.showValueText(v.name + '.hex', hexDump(buf), 'plaintext');
        } else if (pick.id === 'text') {
            await this.showValueText(v.name + '.txt', buf.toString('utf8'), 'plaintext');
        } else if (pick.id === 'image') {
            const dir = vscode.Uri.joinPath(this.context.globalStorageUri, 'values');
            fs.mkdirSync(dir.fsPath, { recursive: true });
            const file = vscode.Uri.joinPath(dir, v.name);
            fs.writeFileSync(file.fsPath, buf);
            await vscode.commands.executeCommand('vscode.open', file, { preview: true });
        } else {
            const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
            const target = await vscode.window.showSaveDialog({
                defaultUri: folder ? vscode.Uri.joinPath(folder.uri, v.name) : undefined,
                saveLabel: 'Save Value',
            });
            if (target) {
                await vscode.workspace.fs.writeFile(target, buf);
                vscode.window.setStatusBarMessage(`Saved ${buf.length} bytes.`, 3000);
            }
        }
    }

    async showValueText(name, text, language) {
        const uri = vscode.Uri.from({ scheme: VALUE_SCHEME, path: '/' + name, query: String(++this.valueCount) });
        this.valueDocs.set(uri.toString(), text);
        let doc = await vscode.workspace.openTextDocument(uri);
        if (doc.languageId !== language) {
            doc = await vscode.languages.setTextDocumentLanguage(doc, language);
        }
        await vscode.window.showTextDocument(doc, { preview: true });
    }

    async reveal(uri, line) {
        if (!uri) {
            return;
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
        const editor = await vscode.window.showTextDocument(doc);
        const pos = new vscode.Position(Math.max(0, Math.min(line, doc.lineCount - 1)), 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }

    async onResultsMessage(msg) {
        if (msg.type === 'cancel') {
            await this.cancel();
        } else if (msg.type === 'copyReady' || msg.type === 'copied') {
            this.copyAnswered(msg);
        } else if (msg.type === 'reveal') {
            const r = msg.resultId ? this.results.store.get(msg.resultId) : null;
            const uri = (r && r.spec && r.spec.uri) || msg.uri || (this.lastRunUri && this.lastRunUri.toString());
            await this.reveal(uri, msg.line);
        } else if (msg.type === 'copyData') {
            await this.copyAs(msg);
        } else if (msg.type === 'openValue') {
            await this.openValue(msg.cell, msg.column, msg.row);
        } else if (msg.type === 'exportResult') {
            await this.exportResult(msg.resultId);
        } else if (msg.type === 'fetchMore') {
            await this.refetch(msg.resultId, true);
        } else if (msg.type === 'refetch') {
            if (msg.pending) {
                const go = await vscode.window.showWarningMessage(
                    `Discard ${msg.pending} pending change${msg.pending === 1 ? '' : 's'} in this result?`,
                    { modal: true, detail: 'Sorting or filtering loads the rows again.' }, 'Discard');
                if (go !== 'Discard') {
                    this.results.request({ type: 'refetchCancelled', resultId: msg.resultId });
                    return;
                }
            }
            await this.refetch(msg.resultId, false, msg.orderBy, msg.where);
        } else if (msg.type === 'pending') {
            this.results.store.setPending(msg.resultId, msg.count);
        } else if (msg.type === 'submitEdits') {
            this.prepareResultEdits(msg);
        } else if (msg.type === 'confirmSubmit') {
            await this.submitResultEdits(msg);
        } else if (msg.type === 'cancelSubmit') {
            const r = this.results.store.get(msg.resultId);
            if (r) {
                r.plan = null;
            }
        } else if (msg.type === 'copySql') {
            const r = this.results.store.get(msg.resultId);
            if (r && r.plan) {
                await this.copyThroughWebview(r.plan.text);
            }
        } else if (msg.type === 'confirmClose') {
            const go = await vscode.window.showWarningMessage(
                `Close the result with ${msg.count} pending change${msg.count === 1 ? '' : 's'}?`,
                { modal: true, detail: 'The changes are discarded.' }, 'Discard');
            if (go === 'Discard') {
                this.results.request({ type: 'closeConfirmed', resultId: msg.resultId });
            }
        } else if (msg.type === 'navigate') {
            await this.followKeyFromResult(msg);
        }
    }

    // ---------------------------------------------------------------- status bar

    createStatusBar() {
        this.connItem = vscode.window.createStatusBarItem('db4code.connection', vscode.StatusBarAlignment.Left, 50);
        this.connItem.name = 'DB4Code Connection';
        this.connItem.command = 'db4code.selectConnection';
        this.runItem = vscode.window.createStatusBarItem('db4code.running', vscode.StatusBarAlignment.Left, 49);
        this.runItem.name = 'DB4Code Running Statement';
        this.runItem.text = '$(loading~spin) Running…';
        this.runItem.tooltip = 'Click to cancel the running statement';
        this.runItem.command = 'db4code.cancel';
        this.txItem = vscode.window.createStatusBarItem('db4code.txMode', vscode.StatusBarAlignment.Left, 48);
        this.txItem.name = 'DB4Code Transaction Mode';
        this.txItem.command = 'db4code.toggleTransactionMode';
        this.commitItem = vscode.window.createStatusBarItem('db4code.commit', vscode.StatusBarAlignment.Left, 47);
        this.commitItem.name = 'DB4Code Commit';
        this.commitItem.command = 'db4code.commit';
        this.rollbackItem = vscode.window.createStatusBarItem('db4code.rollback', vscode.StatusBarAlignment.Left, 46);
        this.rollbackItem.name = 'DB4Code Rollback';
        this.rollbackItem.text = '$(discard) Rollback';
        this.rollbackItem.tooltip = 'Roll back the open transaction of this console';
        this.rollbackItem.command = 'db4code.rollback';
        this.context.subscriptions.push(this.connItem, this.runItem, this.txItem, this.commitItem, this.rollbackItem);
        this.updateStatusBar();
    }

    updateStatusBar() {
        if (!this.connItem) {
            return;
        }
        const editor = vscode.window.activeTextEditor;
        const isSql = editor && editor.document.languageId === 'sql';
        const b = isSql ? this.binding(editor.document.uri) : null;
        const running = Boolean(editor && this.running.has(editor.document.uri.toString()));
        vscode.commands.executeCommand('setContext', 'db4code.bound', Boolean(b));
        vscode.commands.executeCommand('setContext', 'db4code.running', running);
        if (!isSql) {
            this.connItem.hide();
        } else if (!b) {
            this.connItem.text = '$(database) No connection';
            this.connItem.tooltip = 'Choose the connection and schema statements in this file run on';
            this.connItem.color = undefined;
            this.connItem.show();
        } else {
            const def = this.store.get(b.connectionId);
            const l = this.peekLive(b);
            const status = l ? l.session.status : 'disconnected';
            const icon = status === 'error' ? '$(error)' : status === 'connecting' ? '$(loading~spin)' : '$(database)';
            const where = [b.database, b.schema].filter(Boolean).join('.');
            this.connItem.text = `${icon} ${def.name}${where ? ': ' + where : ''}`;
            this.connItem.tooltip = `${def.user}@${def.host}:${def.port}${def.readOnly ? ' (read-only)' : ''}` +
                `${def.production ? ' (production)' : ''}\nClick to change connection or schema`;
            this.connItem.color = def.color ? new vscode.ThemeColor(`db4code.connection.${def.color}`) : undefined;
            this.connItem.show();
        }
        if (running || (this.lastRunUri && this.running.has(this.lastRunUri.toString()))) {
            this.runItem.show();
        } else {
            this.runItem.hide();
        }
        const l = b && this.peekLive(b);
        const tx = l ? l.session.txState(editor.document.uri.toString()) : { manual: false, pending: 0, open: false };
        if (b) {
            this.txItem.text = tx.manual ? '$(git-commit) Tx: Manual' : '$(git-commit) Tx: Auto';
            this.txItem.tooltip = tx.manual
                ? 'Manual: changes stay in a transaction until you commit. Click for Auto.'
                : 'Auto: each statement is committed. Click for Manual.';
            this.txItem.show();
        } else {
            this.txItem.hide();
        }
        if (b && (tx.manual || tx.open)) {
            this.commitItem.text = `$(check) Commit${tx.pending ? ` (${tx.pending})` : ''}`;
            this.commitItem.tooltip = tx.pending
                ? `Commit ${tx.pending} statement${tx.pending === 1 ? '' : 's'} of this console`
                : 'Nothing to commit';
            this.commitItem.color = tx.pending ? new vscode.ThemeColor('statusBarItem.warningForeground') : undefined;
            this.commitItem.backgroundColor = tx.pending
                ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
            this.commitItem.show();
            this.rollbackItem.show();
        } else {
            this.commitItem.hide();
            this.rollbackItem.hide();
        }
    }

    // ---------------------------------------------------------------- transactions

    /** The bound console of the active editor and its session, or null. */
    activeConsole() {
        const editor = vscode.window.activeTextEditor;
        const b = editor && this.binding(editor.document.uri);
        if (!b) {
            return null;
        }
        return { key: editor.document.uri.toString(), session: this.live(b.connectionId, b.database).session, def: b };
    }

    async endTransaction(commit) {
        const c = this.activeConsole();
        if (!c) {
            return;
        }
        if (this.running.has(c.key)) {
            vscode.window.showWarningMessage('A statement is still running in this console. Stop it first.');
            return;
        }
        const n = c.session.txState(c.key).pending;
        await (commit ? c.session.commit(c.key) : c.session.rollback(c.key));
        this.results.post({ type: 'message', level: 'info', time: new Date().toLocaleTimeString(), uri: c.key,
            text: `${commit ? 'Committed' : 'Rolled back'}${n ? ` ${n} statement${n === 1 ? '' : 's'}` : ''}.` });
    }

    async toggleTransactionMode() {
        const c = this.activeConsole();
        if (!c) {
            return;
        }
        if (this.running.has(c.key)) {
            vscode.window.showWarningMessage('A statement is still running in this console. Stop it first.');
            return;
        }
        const tx = c.session.txState(c.key);
        if (tx.manual && tx.open) {
            const pick = await vscode.window.showWarningMessage(
                `${tx.pending} statement${tx.pending === 1 ? ' is' : 's are'} not committed yet.`,
                {
                    modal: true,
                    detail: 'Auto mode commits each statement. Commit or roll back the open transaction first.',
                },
                'Commit', 'Rollback');
            if (!pick) {
                return;
            }
            await (pick === 'Commit' ? c.session.commit(c.key) : c.session.rollback(c.key));
        }
        await c.session.setManual(c.key, !tx.manual);
    }

    /**
     * A console tab with an open transaction was closed. VS Code cannot stop the close, so this asks right after it;
     * the connection stays open until the answer.
     */
    async consoleClosed(uri) {
        const key = uri.toString();
        const b = this.binding(uri);
        const l = b && this.peekLive(b);
        if (!l) {
            return;
        }
        if (this.running.has(key)) {
            return; // the statement finishes on its connection; closing the document later cleans up
        }
        const tx = l.session.txState(key);
        if (tx.open) {
            const pick = await vscode.window.showWarningMessage(
                `"${path.basename(uri.path)}" was closed with ${tx.pending} uncommitted ` +
                `statement${tx.pending === 1 ? '' : 's'}.`,
                { modal: true, detail: 'Closing this dialog without a choice rolls them back.' },
                'Commit', 'Rollback');
            try {
                await (pick === 'Commit' ? l.session.commit(key) : l.session.rollback(key));
            } catch (err) {
                vscode.window.showErrorMessage(`${pick === 'Commit' ? 'Commit' : 'Rollback'} failed: ` +
                    l.session.dialect.describeError(err).message);
            }
        }
        await l.session.closeConsole(key);
    }

    /** Disconnects after asking when consoles still hold uncommitted statements. */
    async disconnect(id) {
        const l = this.live(id);
        const all = this.livesOf(id);
        const n = all.reduce((sum, x) => sum + x.session.pendingTotal(), 0);
        if (n > 0) {
            const go = await vscode.window.showWarningMessage(
                `"${l.def.name}" has ${n} uncommitted statement${n === 1 ? '' : 's'}.`,
                { modal: true, detail: 'Disconnecting rolls them back.' }, 'Disconnect');
            if (go !== 'Disconnect') {
                return false;
            }
        }
        // the other databases first: their connections run through the main session's SSH tunnel
        await Promise.all(all.filter(x => x !== l).map(x => x.session.disconnect().catch(() => {})));
        await l.session.disconnect();
        return true;
    }

    // ---------------------------------------------------------------- explorer actions

    /** The connection of an explorer node, scoped to the node's database (PostgreSQL). */
    defOf(node) {
        return node && node.connId ? this.scoped(this.store.get(node.connId), node.database) : null;
    }

    /** URI of the read-only DDL document of an object. */
    ddlUri(def, kind, schema, name, extra) {
        const q = { c: def.id, k: kind, s: schema, n: name };
        if (def.database) {
            q.d = def.database;
        }
        if (extra) {
            q.x = JSON.stringify(extra);
        }
        const query = new URLSearchParams(q).toString();
        const file = `${name.replace(/[\\/:*?"<>|]+/g, '_')}.sql`;
        return vscode.Uri.from({ scheme: DDL_SCHEME, path: `/${def.name}/${schema}.${file}`, query });
    }

    async showDdl(node) {
        const uri = this.ddlUri(this.defOf(node), node.kind, node.schema, node.name, node.extra);
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: true });
    }

    async provideDdl(uri) {
        const q = new URLSearchParams(uri.query);
        const l = this.live(q.get('c'), q.get('d') || undefined);
        try {
            return await l.session.dialect.showCreate(await l.session.metaDb(), q.get('k'), q.get('s'), q.get('n'),
                q.get('x') ? JSON.parse(q.get('x')) : undefined);
        } catch (err) {
            return `-- ${l.session.dialect.describeError(err).message}`;
        }
    }

    async refreshNode(node) {
        if (!node) {
            for (const l of this.lives.values()) {
                l.meta.invalidate();
            }
            this.explorer.refresh();
            return;
        }
        const l = this.live(node.connId, node.database);
        if (node.kind.startsWith('connection')) {
            for (const x of this.livesOf(node.connId)) {
                x.meta.invalidate();
            }
            this.explorer.refresh();
            return;
        }
        if (node.kind === 'database') {
            if (l.session.status === 'error') {
                l.session.setStatus('disconnected');
            }
            l.meta.invalidate();
            this.explorer.refresh();
            return;
        }
        if (node.kind === 'table' || node.kind === 'view') {
            l.meta.invalidateTable(node.schema);
        } else {
            l.meta.invalidate(node.schema);
        }
        this.explorer.refresh(node);
    }

    /**
     * After DDL: drop cached metadata of the schema (all schemas when none given) and refresh the tree. Given a
     * connection id, every database of it is affected; given a (scoped) definition, only its database.
     */
    schemaChanged(conn, schema) {
        const lives = typeof conn === 'string' ? this.livesOf(conn) : [this.peekLive({ connectionId: conn.id,
            database: conn.database })].filter(Boolean);
        for (const l of lives) {
            l.meta.invalidate(schema);
        }
        this.explorer.refresh();
    }

    openTable(def, schema, table, kind, opts) {
        return openTableEditor(this, def, schema, table, kind, opts);
    }

    /** Declared foreign keys of a schema plus the virtual relations drawn in ER diagrams of the connection. */
    async foreignKeys(def, schema) {
        const { meta, session } = this.liveOf(def);
        const scope = session.hasDatabases ? `${def.id}\0${def.database}` : def.id;
        const virtual = ((this.context.globalState.get(VIRTUAL_KEY) || {})[scope] || [])
            .filter(v => v.schema === schema).map(v => ({ ...v, name: 'virtual relation' }));
        return [...await meta.level(schema, 'foreignKeys'), ...virtual];
    }

    /**
     * Follows a foreign key from a row: to the row it references, or to the rows referencing it (in the same schema).
     * Opens the table editor of that table filtered to the matching rows.
     * @param {{def: object, schema: string, table: string, column: string, values: Object<string, any>,
     *     direction: 'referenced'|'referencing'}} p
     */
    async followKey(p) {
        const d = this.liveOf(p.def).session.dialect;
        const fks = await this.foreignKeys(p.def, p.schema);
        const targets = p.direction === 'referenced' ? referencedTargets(fks, p.table, p.column)
            : referencingTargets(fks, p.schema, p.table, p.column);
        if (!targets.length) {
            vscode.window.showInformationMessage(p.direction === 'referenced'
                ? `${p.column} is not part of a foreign key of ${p.table}.`
                : `No table in ${p.schema} references ${p.table}.`);
            return;
        }
        let target = targets[0];
        if (targets.length > 1) {
            const pick = await vscode.window.showQuickPick(targets.map(t => ({
                label: t.label, description: t.fk.name, target: t,
            })), { placeHolder: p.direction === 'referenced' ? 'Go to the row referenced through'
                : 'Show the rows of' });
            if (!pick) {
                return;
            }
            target = pick.target;
        }
        const m = matchValues(target, p.values);
        if (m.error) {
            vscode.window.showInformationMessage(m.error);
            return;
        }
        const pairs = [];
        for (const x of m.pairs) {
            let value = x.value;
            if (value && typeof value === 'object') {
                // bytes: the webview has a preview, the host keeps the full value while it is in memory
                const buf = value.ref ? this.blobs.get(value.ref) : null;
                if (!buf && !(value.hex && value.hex.length >= value.size * 2)) {
                    vscode.window.showWarningMessage('The key value is no longer in memory. Reload and try again.');
                    return;
                }
                value = { hex: buf ? buf.toString('hex') : value.hex };
            }
            pairs.push({ column: x.column, value });
        }
        this.openTable(p.def, target.schema, target.table, 'table', { where: d.matchCondition(pairs) });
    }

    /**
     * Opens a console with a SELECT, INSERT, UPDATE or DELETE of a table. Values are `:column` parameters, so running
     * it asks for them; UPDATE and DELETE match the row by its key (all columns when the table has none).
     */
    async generate(node, kind) {
        const def = this.defOf(node);
        const { meta, session } = this.liveOf(def);
        const d = session.dialect;
        const [columns, indexes] = await Promise.all([meta.forTable(node.schema, node.name, 'columns'),
            meta.forTable(node.schema, node.name, 'indexes')]);
        const names = columns.map(c => c.name);
        // generated columns cannot be written; auto-increment ones are usually left to the server
        const writable = columns.filter(c => d.editKind(c) !== 'none' && !c.autoIncrement).map(c => c.name);
        const identity = rowIdentity(columns, indexes);
        const key = identity ? identity.columns : names;
        const set = writable.filter(n => !key.includes(n));
        const sql = {
            select: () => d.selectFrom(node.schema, node.name, names),
            insert: () => d.insertTemplate(node.schema, node.name, writable),
            update: () => d.updateTemplate(node.schema, node.name, set.length ? set : writable, key),
            delete: () => d.deleteTemplate(node.schema, node.name, key),
        }[kind]();
        await this.newConsole(def, node.schema, sql + ';\n');
    }

    /** Explorer nodes a command acts on: the multi-selection when the clicked node is part of it. */
    nodesOf(node, nodes) {
        const list = nodes && nodes.length && nodes.includes(node) ? nodes : [node];
        return list.filter(n => n && n.connId === node.connId);
    }

    /** Truncate or drop explorer objects after a modal that names them. */
    async destroy(action, node, nodes) {
        const DROPPABLE = new Set(['schema', 'table', 'view', 'procedure', 'function', 'trigger', 'event']);
        const list = this.nodesOf(node, nodes).filter(n => (action === 'truncate' ? n.kind === 'table'
            : DROPPABLE.has(n.kind)));
        if (!list.length) {
            return;
        }
        const def = this.defOf(list[0]);
        if (def.readOnly) {
            vscode.window.showWarningMessage(`"${def.name}" is a read-only connection.`);
            return;
        }
        const label = n => (n.kind === 'schema' ? `schema ${n.schema}` : `${n.kind} ${n.schema}.${n.name}`);
        const verb = action === 'truncate' ? 'Truncate' : 'Drop';
        const what = list.length === 1 ? label(list[0]) : `${list.length} objects`;
        const effect = action === 'truncate' ? 'All rows are deleted.'
            : list.some(n => n.kind === 'schema') ? 'The schema is deleted with every table and all data in it.'
                : list.some(n => n.kind === 'table') ? 'The table is deleted with all its rows.' : 'It is deleted.';
        const detail = [
            list.length > 1 ? list.map(label).join('\n') : '',
            `${effect} This cannot be undone.`,
            def.production ? `"${def.name}" is a production connection.` : '',
        ].filter(Boolean).join('\n\n');
        const go = await vscode.window.showWarningMessage(`${verb} ${what}?`, { modal: true, detail }, verb);
        if (go !== verb) {
            return;
        }
        const { session } = this.liveOf(def);
        const d = session.dialect;
        let done = 0;
        try {
            for (const n of list) {
                const sql = action === 'truncate' ? d.truncateStatement(n.schema, n.name)
                    : d.dropStatement(n.kind, n.schema, n.name, n.extra || {});
                await session.change('db4code-ddl', sql);
                this.log(`${def.name}: ${sql}`);
                done++;
            }
        } catch (err) {
            vscode.window.showErrorMessage(`${verb} ${label(list[done])} failed: ${d.describeError(err).message}` +
                (done ? ` (${done} done before)` : ''));
        } finally {
            const schemas = new Set(list.map(n => n.schema));
            for (const sch of schemas) {
                this.schemaChanged(def, list.some(n => n.kind === 'schema') ? undefined : sch);
            }
        }
        if (done === list.length) {
            vscode.window.setStatusBarMessage(`${verb === 'Drop' ? 'Dropped' : 'Truncated'} ${what}.`, 4000);
        }
    }

    // ---------------------------------------------------------------- export, dump, import, run file

    /** Asks for format, its options and the target file; null when cancelled. Choices are remembered. */
    async askExport(baseName) {
        const last = { format: 'csv', separator: ',', header: true, quoteAll: false, encoding: 'utf8',
            batchSize: 100, ...(this.context.globalState.get(EXPORT_KEY) || {}) };
        const pickOne = async (placeHolder, items, current) => {
            const list = items.map(([id, label]) => ({ label, id, description: id === current ? 'last used' : '' }));
            const sorted = [...list.filter(i => i.id === current), ...list.filter(i => i.id !== current)];
            const p = await vscode.window.showQuickPick(sorted, { placeHolder });
            return p ? p.id : undefined;
        };
        const o = { ...last };
        o.format = await pickOne('Export format', Object.entries(EXPORT_FORMATS), last.format);
        if (!o.format) {
            return null;
        }
        if (o.format === 'csv') {
            o.separator = await pickOne('CSV separator', [[',', 'Comma ,'], [';', 'Semicolon ; (German Excel)'],
                ['\t', 'Tab'], ['|', 'Pipe |']], last.separator);
            if (o.separator === undefined) {
                return null;
            }
            const toggles = await vscode.window.showQuickPick([
                { label: 'Header row', id: 'header', picked: last.header },
                { label: 'Quote every value', id: 'quoteAll', picked: last.quoteAll },
            ], { placeHolder: 'CSV options', canPickMany: true });
            if (!toggles) {
                return null;
            }
            o.header = toggles.some(t => t.id === 'header');
            o.quoteAll = toggles.some(t => t.id === 'quoteAll');
        }
        if (o.format === 'sql') {
            const n = await vscode.window.showInputBox({ title: 'Rows per INSERT statement',
                value: String(last.batchSize), validateInput: v => (/^\d+$/.test(v) && Number(v) > 0 ? null
                    : 'A whole number above 0') });
            if (n === undefined) {
                return null;
            }
            o.batchSize = Number(n);
        }
        o.encoding = o.format === 'json' ? 'utf8' : await pickOne('Encoding', Object.entries(ENCODINGS), last.encoding);
        if (!o.encoding) {
            return null;
        }
        const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        const name = `${baseName.replace(/[\\/:*?"<>|]+/g, '_')}.${EXTENSIONS[o.format]}`;
        const target = await vscode.window.showSaveDialog({
            defaultUri: folder ? vscode.Uri.joinPath(folder.uri, name) : undefined, saveLabel: 'Export',
        });
        if (!target || target.scheme !== 'file') {
            return null;
        }
        await this.context.globalState.update(EXPORT_KEY, o);
        return { ...o, file: target.fsPath };
    }

    /** Streams the rows of `sql` into a file, on a connection of its own, with a cancellable progress. */
    async exportRows(def, schema, sql, baseName, target) {
        const o = await this.askExport(baseName);
        if (!o) {
            return;
        }
        const { session } = this.liveOf(def);
        const key = `db4code-export:${Date.now()}`;
        const out = new Output(o.file, o.encoding);
        const started = Date.now();
        try {
            const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
                title: `Exporting ${baseName}`, cancellable: true }, (progress, token) => {
                token.onCancellationRequested(() => session.cancel(key).catch(() => {}));
                return exportQuery({ session, key, schema, sql, format: o.format, out,
                    options: { ...o, target: target || session.dialect.quoteIdent(baseName) },
                    onProgress: n => progress.report({ message: `${n} rows` }) });
            });
            await out.close();
            this.log(`${def.name}: exported ${res.rows} rows to ${o.file} in ${Date.now() - started} ms`);
            const open = await vscode.window.showInformationMessage(
                `Exported ${res.rows} row${res.rows === 1 ? '' : 's'} to ${path.basename(o.file)}.`, 'Open');
            if (open) {
                await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(o.file));
            }
        } catch (err) {
            await out.close().catch(() => {});
            const d = session.dialect.describeError(err);
            if (!d.cancelled) {
                vscode.window.showErrorMessage(`Export failed: ${d.message}`);
            } else {
                vscode.window.setStatusBarMessage('Export cancelled.', 4000);
            }
        } finally {
            await session.closeConsole(key).catch(() => {});
        }
    }

    exportTable(node) {
        const def = this.defOf(node);
        const d = this.liveOf(def).session.dialect;
        return this.exportRows(def, node.schema, d.selectFrom(node.schema, node.name), node.name,
            d.quoteIdent(node.name));
    }

    /** A result tab: a plain SELECT runs again in full (with its sort and filter); anything else exports its rows. */
    async exportResult(resultId) {
        const r = this.results.store.get(resultId);
        if (!r || !r.spec) {
            return;
        }
        const def = this.scoped(this.store.get(r.spec.connectionId), r.spec.database);
        if (!def) {
            return;
        }
        const d = this.liveOf(def).session.dialect;
        const start = r.events[0];
        const tables = [...new Set(start.columns.map(c => c.table).filter(Boolean))];
        const base = tables.length === 1 ? tables[0] : 'result';
        const full = d.pageQuery(r.spec.sql, { limit: Number.MAX_SAFE_INTEGER, orderBy: r.spec.orderBy,
            where: r.spec.where });
        if (full) {
            await this.exportRows(def, r.spec.schema, full, base, d.quoteIdent(base));
            return;
        }
        const o = await this.askExport(base);
        if (!o) {
            return;
        }
        const rows = r.events.filter(e => e.type === 'rows').flatMap(e => e.rows).map(row => row.map(c => {
            if (c && typeof c === 'object' && c.bin) {
                return this.blobs.get(c.ref) || Buffer.from(c.hex, 'hex');
            }
            return c;
        }));
        const out = new Output(o.file, o.encoding);
        const w = createWriter(o.format, start.columns, { ...o, target: d.quoteIdent(base) }, d);
        await out.write(w.start());
        await out.write(w.rows(rows));
        await out.write(w.end());
        await out.close();
        vscode.window.setStatusBarMessage(`Exported ${rows.length} rows to ${path.basename(o.file)}.`, 5000);
    }

    /** Dumps a schema or the selected tables: built in, or with mysqldump when it is installed and chosen. */
    async dump(node, nodes) {
        const def = this.defOf(node);
        const tables = node.kind === 'schema' ? null : this.nodesOf(node, nodes)
            .filter(n => (n.kind === 'table' || n.kind === 'view') && n.schema === node.schema).map(n => n.name);
        const { session } = this.liveOf(def);
        const tool = findDumpTool(session.dialect);
        let useTool = false;
        if (tool) {
            const pick = await vscode.window.showQuickPick([
                { label: 'Built-in', description: 'DDL and INSERT statements written by DB4Code', id: 'builtin' },
                { label: tool.command, description: 'the installed tool', id: 'tool' },
            ], { placeHolder: 'Dump with' });
            if (!pick) {
                return;
            }
            useTool = pick.id === 'tool';
        }
        let options = { data: true, drop: true, programs: true, batchSize: 100 };
        if (!useTool) {
            const picked = await vscode.window.showQuickPick([
                { label: 'Data', id: 'data', picked: true },
                { label: 'DROP before CREATE', id: 'drop', picked: true },
                { label: tables ? 'Triggers of these tables'
                    : session.hasDatabases ? 'Routines and triggers' : 'Routines, triggers and events', id: 'programs',
                    picked: true },
            ], { placeHolder: 'Include', canPickMany: true });
            if (!picked) {
                return;
            }
            options = { ...options, data: false, drop: false, programs: false };
            for (const p of picked) {
                options[p.id] = true;
            }
        }
        const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        const name = `${node.schema}${tables && tables.length === 1 ? '.' + tables[0] : ''}.sql`;
        const target = await vscode.window.showSaveDialog({
            defaultUri: folder ? vscode.Uri.joinPath(folder.uri, name) : undefined, saveLabel: 'Dump',
            filters: { SQL: ['sql'] },
        });
        if (!target || target.scheme !== 'file') {
            return;
        }
        const key = `db4code-dump:${Date.now()}`;
        const started = Date.now();
        try {
            await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
                title: `Dumping ${node.schema}`, cancellable: true }, async (progress, token) => {
                if (useTool) {
                    await session.connect();
                    const problem = session.dialect.dumpToolProblem
                        && session.dialect.dumpToolProblem(tool.version, session.serverVersion);
                    if (problem) {
                        throw new Error(problem);
                    }
                    let host = def.host;
                    let port = def.port;
                    let ssl = def.ssl;
                    let local = null;
                    if (def.ssh.enabled) {
                        local = await (await session.sshTunnel()).listen(def.host, def.port);
                        host = '127.0.0.1';
                        port = local.port;
                        // the certificate names the database host, not 127.0.0.1
                        ssl = ssl.mode === 'verify-full' ? { ...ssl, mode: 'verify-ca' } : ssl;
                    }
                    try {
                        await runDumpTool({ tool, dialect: session.dialect, password: await session.resolvePassword(),
                            file: target.fsPath, conn: { host, port, user: def.user, ssl, schema: node.schema, tables,
                                database: session.database, batchSize: options.batchSize,
                                mariadbServer: session.flavor === 'mariadb' },
                            onCancel: kill => token.onCancellationRequested(kill) });
                    } finally {
                        if (local) {
                            local.close();
                        }
                    }
                    return;
                }
                const out = new Output(target.fsPath, 'utf8');
                let cancelled = false;
                token.onCancellationRequested(() => {
                    cancelled = true;
                    session.cancel(key).catch(() => {});
                });
                try {
                    await dumpSchema({ session, key, schema: node.schema, tables, options, out,
                        isCancelled: () => cancelled, onProgress: t => progress.report({ message: t }) });
                } finally {
                    await out.close();
                }
            });
            this.log(`${def.name}: dumped ${node.schema} to ${target.fsPath} in ${Date.now() - started} ms`);
            const open = await vscode.window.showInformationMessage(`Dumped ${node.schema} to ` +
                `${path.basename(target.fsPath)}.`, 'Open');
            if (open) {
                await vscode.commands.executeCommand('vscode.open', target);
            }
        } catch (err) {
            if (!(err && err.userCancelled) && !session.dialect.describeError(err).cancelled) {
                vscode.window.showErrorMessage(`Dump failed: ${session.dialect.describeError(err).message}`);
            }
        } finally {
            await session.closeConsole(key).catch(() => {});
        }
    }

    async importData(node) {
        const def = this.defOf(node);
        if (def.readOnly) {
            vscode.window.showWarningMessage(`"${def.name}" is a read-only connection.`);
            return;
        }
        const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Import',
            filters: { 'CSV files': ['csv', 'tsv', 'txt'], 'All files': ['*'] } });
        if (picked && picked[0]) {
            openCsvImport(this, def, node.schema, node.name, picked[0].fsPath);
        }
    }

    /**
     * Runs a .sql file statement by statement on a connection of its own. From the explorer: on that connection
     * and schema; from a file: asks for them.
     */
    async runFile(arg) {
        let def;
        let schema;
        let uri = arg instanceof vscode.Uri ? arg : null;
        if (arg && arg.connId) {
            def = this.defOf(arg);
            schema = arg.schema || (this.liveOf(def).session.hasDatabases ? '' : def.database);
        } else {
            def = await this.pickConnection('Run the SQL file on');
            if (!def) {
                return;
            }
            const target = await this.pickTarget(def);
            if (!target) {
                return;
            }
            def = this.scoped(def, target.database);
            schema = target.schema;
        }
        if (!uri) {
            const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Run',
                filters: { 'SQL files': ['sql'], 'All files': ['*'] } });
            uri = picked && picked[0];
        }
        if (!uri || uri.scheme !== 'file') {
            return;
        }
        const name = path.basename(uri.fsPath);
        if (def.production) {
            const go = await vscode.window.showWarningMessage(`Run ${name} on "${def.name}"?`,
                { modal: true, detail: `"${def.name}" is a production connection.` }, 'Run');
            if (go !== 'Run') {
                return;
            }
        }
        const { session } = this.liveOf(def);
        const key = `db4code-file:${Date.now()}`;
        let continueAll = false;
        let cancelled = false;
        const started = Date.now();
        await this.results.reveal();
        const message = (level, text, line) => this.results.post({ type: 'message', level, text, line,
            uri: uri.toString(), time: new Date().toLocaleTimeString() });
        try {
            const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
                title: `Running ${name}`, cancellable: true }, (progress, token) => {
                token.onCancellationRequested(() => {
                    cancelled = true;
                    session.cancel(key).catch(() => {});
                });
                let lastPct = 0;
                return runSqlFile({
                    session, key, schema: schema || undefined, file: uri.fsPath,
                    isCancelled: () => cancelled,
                    onProgress: n => {
                        const pct = n.total ? Math.floor(n.bytes / n.total * 100) : 100;
                        progress.report({ increment: pct - lastPct, message: `${n.statements} statements` });
                        lastPct = pct;
                    },
                    onError: async e => {
                        message('error', `${e.message}\n${firstLine(e.statement.text)}`, e.line);
                        if (continueAll) {
                            return 'continue';
                        }
                        const pick = await vscode.window.showWarningMessage(
                            `${name}, line ${e.line + 1}: ${e.message}`, { modal: true },
                            'Continue', 'Continue on All Errors');
                        continueAll = pick === 'Continue on All Errors';
                        return pick ? 'continue' : 'stop';
                    },
                    logSql: (sql, ms) => {
                        if (config().log === 'all') {
                            this.log(`${def.name} (${ms} ms): ${sql}`);
                        }
                    },
                });
            });
            const secs = ((Date.now() - started) / 1000).toFixed(1);
            const text = `${name}: ${res.statements} statement${res.statements === 1 ? '' : 's'} ran in ${secs} s` +
                (res.failed ? `, ${res.failed} failed` : '') + (res.stopped ? ', stopped' : '') +
                (res.cancelled ? ', cancelled' : '') + '.';
            message(res.failed ? 'error' : 'info', text);
            this.log(`${def.name}: ${text}`);
            vscode.window.setStatusBarMessage(text, 6000);
        } finally {
            await session.closeConsole(key).catch(() => {});
            this.schemaChanged(def);
        }
    }

    async importIntellij() {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFolders: false,
            openLabel: 'Import', filters: { 'IntelliJ data sources': ['xml'] },
            title: 'Select .idea/dataSources.xml' });
        if (!picked || !picked[0]) {
            return;
        }
        const file = picked[0].fsPath;
        const local = path.join(path.dirname(file), 'dataSources.local.xml');
        const found = parseIntellijDataSources(fs.readFileSync(file, 'utf8'),
            fs.existsSync(local) ? fs.readFileSync(local, 'utf8') : '');
        if (!found.length) {
            vscode.window.showWarningMessage('No MySQL, MariaDB or PostgreSQL data sources found in that file.');
            return;
        }
        const chosen = await vscode.window.showQuickPick(found.map(def => ({
            label: def.name, description: `${def.user || '?'}@${def.host}:${def.port}${def.database ? '/' +
                def.database : ''}`, picked: true, def,
        })), { canPickMany: true, placeHolder: 'Connections to import (passwords are asked on first connect)' });
        if (!chosen || !chosen.length) {
            return;
        }
        for (const { def } of chosen) {
            await this.store.save(def, {});
        }
        await this.connectionsChanged();
        vscode.window.showInformationMessage(`Imported ${chosen.length} connection${chosen.length === 1 ? '' : 's'}.`);
    }

    async deleteConnection(def) {
        const go = await vscode.window.showWarningMessage(`Delete connection "${def.name}"?`,
            { modal: true, detail: 'Its saved password is removed too. The databases are not touched.' }, 'Delete');
        if (go !== 'Delete') {
            return;
        }
        for (const ed of tableEditorsOf(def.id)) {
            ed.pending = []; // the connection is going away; nothing to submit to
            ed.panel.dispose();
        }
        await this.dropLive(def.id);
        await this.store.remove(def.id);
        await this.connectionsChanged();
    }

    async importDatabaseClient() {
        const picked = await vscode.window.showOpenDialog({
            canSelectMany: false, openLabel: 'Import', filters: { 'Database Client export': ['json'] },
        });
        if (!picked || !picked[0]) {
            return;
        }
        let found;
        try {
            found = parseDatabaseClientConfig(fs.readFileSync(picked[0].fsPath, 'utf8'));
        } catch (err) {
            vscode.window.showErrorMessage(`Not a Database Client export: ${err.message}`);
            return;
        }
        if (!found.length) {
            vscode.window.showWarningMessage('No MySQL, MariaDB or PostgreSQL connections found in that file.');
            return;
        }
        const chosen = await vscode.window.showQuickPick(found.map(f => ({
            label: f.def.name, description: `${f.def.user}@${f.def.host}:${f.def.port}`, picked: true, f,
        })), { canPickMany: true, placeHolder: 'Connections to import' });
        if (!chosen || !chosen.length) {
            return;
        }
        for (const { f } of chosen) {
            await this.store.save(f.def, {
                password: f.password || undefined,
                sshPassword: f.sshPassword || undefined,
                sshPassphrase: f.sshPassphrase || undefined,
            });
        }
        await this.connectionsChanged();
        vscode.window.showInformationMessage(`Imported ${chosen.length} connection${chosen.length === 1 ? '' : 's'}.`);
    }

    /**
     * Go to a table or view by name across the connected databases (nothing connects or asks for a password, unless
     * no connection is open yet). Tables already loaded show at once; the other schemas load in the background.
     */
    async gotoObject() {
        let lives = [...this.lives.values()].filter(l => l.session.status === 'connected');
        if (!lives.length) {
            const def = await this.pickConnection('No connection is open. Connect to');
            if (!def || !(await this.connectFor(def))) {
                return;
            }
            lives = [this.live(def.id)];
        }
        const qp = vscode.window.createQuickPick();
        qp.placeholder = 'Table or view name in the connected databases';
        qp.matchOnDescription = true;
        qp.busy = true;
        const ddlBtn = { iconPath: new vscode.ThemeIcon('file-code'), tooltip: 'Show DDL' };
        const selectBtn = { iconPath: new vscode.ThemeIcon('terminal'), tooltip: 'New console with a SELECT' };
        const items = [];
        let timer = null;
        const flush = () => {
            timer = null;
            qp.items = items.slice().sort((a, b) => a.sortKey.localeCompare(b.sortKey));
        };
        const add = (l, schema, tables) => {
            const where = [l.session.hasDatabases ? l.session.database : '', schema].filter(Boolean).join('.');
            for (const t of tables) {
                items.push({
                    label: `$(${t.kind === 'view' ? 'eye' : 'table'}) ${t.name}`,
                    description: `${l.def.name}: ${where}`,
                    buttons: [ddlBtn, selectBtn],
                    sortKey: `${t.name.toLowerCase()}\0${l.def.name}\0${where}`,
                    node: { connId: l.def.id, database: l.session.database, schema, name: t.name, kind: t.kind },
                });
            }
            if (!timer) {
                timer = setTimeout(flush, 100);
            }
        };
        const act = (item, how) => {
            qp.hide();
            const n = item.node;
            if (how === 'ddl') {
                return this.showDdl(n);
            }
            if (how === 'select') {
                return this.generate(n, 'select');
            }
            return this.openTable(this.defOf(n), n.schema, n.name, n.kind);
        };
        const run = (item, how) => Promise.resolve().then(() => act(item, how)).catch(err =>
            vscode.window.showErrorMessage(String(err && err.message || err)));
        qp.onDidAccept(() => qp.selectedItems[0] && run(qp.selectedItems[0]));
        qp.onDidTriggerItemButton(e => run(e.item, e.button === ddlBtn ? 'ddl' : 'select'));
        let closed = false;
        qp.onDidHide(() => {
            closed = true;
            qp.dispose();
        });
        qp.show();
        // a few schemas at a time, so a server with hundreds of schemas does not get hundreds of queries at once
        const jobs = [];
        await Promise.all(lives.map(async l => {
            try {
                const schemas = await l.meta.schemas();
                for (const sch of schemas) {
                    if (!sch.system && schemaVisible(l.def.schemaFilter, sch.name)) {
                        jobs.push({ l, schema: sch.name });
                    }
                }
            } catch (err) {
                this.log(`Go to Object: ${l.def.name}: ${l.session.dialect.describeError(err).message}`);
            }
        }));
        const worker = async () => {
            while (jobs.length && !closed) {
                const { l, schema } = jobs.shift();
                try {
                    add(l, schema, await l.meta.level(schema, 'tables'));
                } catch (err) {
                    this.log(`Go to Object: ${l.def.name}.${schema}: ${l.session.dialect.describeError(err).message}`);
                }
            }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
        if (!closed) {
            if (timer) {
                clearTimeout(timer);
            }
            flush();
            qp.busy = false;
            if (!items.length) {
                qp.placeholder = 'No tables or views in the connected databases';
            }
        }
    }

    async showHistory() {
        const qp = vscode.window.createQuickPick();
        qp.placeholder = 'Search query history';
        qp.matchOnDetail = true;
        const runBtn = { iconPath: new vscode.ThemeIcon('play'), tooltip: 'Run again' };
        const names = new Map(this.store.list().map(d => [d.id, d.name]));
        qp.items = this.history.search('').filter(e => names.has(e.connectionId)).slice(0, 2000).map(e => ({
            label: `${e.ok ? '' : '$(error) '}${firstLine(e.sql)}`,
            description: `${names.get(e.connectionId)}` +
                `${e.database || e.schema ? ': ' + [e.database, e.schema].filter(Boolean).join('.') : ''}` +
                ` · ${new Date(e.time).toLocaleString()}` +
                `${e.ms != null ? ` · ${e.ms} ms` : ''}${e.rows != null ? ` · ${e.rows} rows` : ''}`,
            detail: e.sql.replace(/\s+/g, ' ').slice(0, 300),
            buttons: [runBtn],
            entry: e,
        }));
        const open = async (entry, runIt) => {
            qp.hide();
            const def = this.scoped(this.store.get(entry.connectionId), entry.database);
            const editor = await this.newConsole(def, entry.schema, entry.sql + '\n');
            if (runIt) {
                editor.selection = new vscode.Selection(0, 0, 0, 0);
                await this.run(editor, 'script');
            }
        };
        qp.onDidAccept(() => qp.selectedItems[0] && open(qp.selectedItems[0].entry, false));
        qp.onDidTriggerItemButton(e => open(e.item.entry, true));
        qp.onDidHide(() => qp.dispose());
        qp.show();
    }

    // ---------------------------------------------------------------- registration

    register() {
        const c = this.context;
        const reg = (id, fn) => c.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
            try {
                await fn(...args);
            } catch (err) {
                if (!(err && err.userCancelled)) {
                    vscode.window.showErrorMessage(String(err && err.message || err));
                }
            }
        }));
        const editorOf = uri => {
            const active = vscode.window.activeTextEditor;
            if (!uri || (active && active.document.uri.toString() === String(uri))) {
                return active;
            }
            return vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === String(uri));
        };
        const panelCtx = () => ({
            extensionUri: c.extensionUri,
            store: this.store,
            workspaceAvailable: Boolean(this.wsFile),
            onSaved: def => this.connectionsChanged(def.id),
            verifyHostKey: (d, fp) => this.verifyHostKey(d, fp),
        });

        const tree = this.tree = vscode.window.createTreeView('db4code.explorer',
            { treeDataProvider: this.explorer, showCollapseAll: true, canSelectMany: true });
        c.subscriptions.push(tree);
        c.subscriptions.push(vscode.window.registerWebviewViewProvider('db4code.results', this.results,
            { webviewOptions: { retainContextWhenHidden: true } }));

        reg('db4code.addConnection', () => openConnectionPanel(panelCtx(), null, true));
        reg('db4code.editConnection', node => openConnectionPanel(panelCtx(), this.defOf(node), false));
        reg('db4code.duplicateConnection', node => {
            const def = this.defOf(node);
            return openConnectionPanel(panelCtx(), { ...def, id: undefined, name: `${def.name} (copy)` }, true);
        });
        reg('db4code.deleteConnection', node => this.deleteConnection(this.defOf(node)));
        reg('db4code.importDatabaseClient', () => this.importDatabaseClient());
        reg('db4code.connect', async node => {
            await this.live(node.connId).session.connect();
        });
        reg('db4code.disconnect', node => this.disconnect(node.connId));
        reg('db4code.reconnect', async node => {
            if (await this.disconnect(node.connId)) {
                for (const l of this.livesOf(node.connId)) {
                    l.meta.invalidate();
                }
                this.explorer.refresh();
            }
        });
        reg('db4code.toggleTransactionMode', () => this.toggleTransactionMode());
        reg('db4code.commit', () => this.endTransaction(true));
        reg('db4code.rollback', () => this.endTransaction(false));
        reg('db4code.refresh', node => this.refreshNode(node));
        reg('db4code.refreshAll', () => this.refreshNode(null));
        reg('db4code.newConsole', async node => {
            const def = node ? this.defOf(node) : await this.pickConnection('Open a console on');
            if (def) {
                await this.newConsole(def, node && node.schema);
            }
        });
        for (const kind of ['select', 'insert', 'update', 'delete']) {
            reg(`db4code.generate${kind[0].toUpperCase()}${kind.slice(1)}`, node => this.generate(node, kind));
        }
        reg('db4code.showDdl', node => this.showDdl(node));
        reg('db4code.copyName',
            node => vscode.env.clipboard.writeText(node.kind === 'schema' ? node.schema
                : node.kind === 'database' ? node.database : node.name));
        reg('db4code.copyQualifiedName', node => vscode.env.clipboard.writeText(
            node.kind === 'column' ? `${node.schema}.${node.table}.${node.name}` : `${node.schema}.${node.name}`));
        reg('db4code.runStatement', (uri, offset) => {
            const e = editorOf(uri);
            return e && this.run(e, 'statement', typeof offset === 'number' ? offset : undefined);
        });
        reg('db4code.runScript', () => {
            const e = vscode.window.activeTextEditor;
            return e && this.run(e, 'script');
        });
        reg('db4code.explainStatement', (uri, offset) => {
            const e = editorOf(uri);
            return e && this.run(e, 'explain', typeof offset === 'number' ? offset : undefined);
        });
        reg('db4code.explainRaw', (uri, offset) => {
            const e = editorOf(uri);
            return e && this.run(e, 'explainRaw', typeof offset === 'number' ? offset : undefined);
        });
        reg('db4code.gotoObject', () => this.gotoObject());
        reg('db4code.cancel', () => this.cancel());
        reg('db4code.selectConnection', () => {
            const e = vscode.window.activeTextEditor;
            return e && this.chooseBinding(e.document.uri);
        });
        reg('db4code.showHistory', () => this.showHistory());
        // context menu commands get the webview's context; a table editor's grid acts on that editor
        const menuTarget = arg => {
            const ed = activeTableEditor();
            if (arg && arg.webview) {
                return arg.webview === TABLE_VIEW ? ed : this.results;
            }
            return ed || this.results;
        };
        const menu = (arg, msg) => {
            const target = menuTarget(arg);
            if (target) {
                target.request({ type: 'menu', ...msg });
            }
        };
        reg('db4code.results.copy', arg => menu(arg, { action: 'copyAs', format: 'tsv' }));
        for (const format of Object.keys(FORMATS)) {
            reg(`db4code.results.copyAs.${format}`, arg => menu(arg, { action: 'copyAs', format }));
        }
        reg('db4code.results.openValue', arg => menu(arg, { action: 'openValue' }));
        reg('db4code.results.recordView', () => this.results.request({ type: 'menu', action: 'recordView' }));
        reg('db4code.results.goToReferenced', arg => menu(arg, { action: 'referenced' }));
        reg('db4code.results.showReferencing', arg => menu(arg, { action: 'referencing' }));
        // editing actions act on the table editor or on an editable result, whichever grid the menu came from
        for (const action of ['editCell', 'addRow', 'cloneRow', 'deleteRows', 'setNull', 'setDefault', 'loadFile',
            'revertSelected', 'submit']) {
            reg(`db4code.table.${action}`, arg => menu(arg, { action }));
        }
        reg('db4code.modifyTable', node => openDesigner(this, this.defOf(node), node.schema, node.name));
        reg('db4code.newTable', node => openDesigner(this, this.defOf(node), node.schema, null));
        reg('db4code.erDiagram', (node, nodes) => {
            const list = this.nodesOf(node, nodes).filter(n => n.kind === 'table' || n.kind === 'view')
                .filter(n => n.schema === node.schema);
            const selected = node.kind === 'table' || node.kind === 'view' ? list.map(n => n.name) : null;
            return openDiagram(this, this.defOf(node), node.schema, selected);
        });
        reg('db4code.exportData', node => this.exportTable(node));
        reg('db4code.dumpSchema', (node, nodes) => this.dump(node, nodes));
        reg('db4code.importData', node => this.importData(node));
        reg('db4code.runSqlFile', arg => this.runFile(arg));
        reg('db4code.importIntellij', () => this.importIntellij());
        reg('db4code.results.export', arg => menu(arg, { action: 'export' }));
        reg('db4code.truncateTable', (node, nodes) => this.destroy('truncate', node, nodes));
        reg('db4code.dropObject', (node, nodes) => this.destroy('drop', node, nodes));
        reg('db4code.openTable', node => openTableEditor(this, this.defOf(node), node.schema, node.name, node.kind));
        reg('db4code.showOutput', () => this.output.show());

        c.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(DDL_SCHEME, {
            provideTextDocumentContent: uri => this.provideDdl(uri),
        }));
        c.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(VALUE_SCHEME, {
            provideTextDocumentContent: uri => this.valueDocs.get(uri.toString()) ?? '',
        }));
        new SqlLanguage(this).register(c);
        c.subscriptions.push(vscode.languages.registerCodeLensProvider({ language: 'sql' }, {
            onDidChangeCodeLenses: this.lensEmitter.event,
            provideCodeLenses: doc => this.codeLenses(doc),
        }));
        c.subscriptions.push(vscode.window.registerFileDecorationProvider({
            onDidChangeFileDecorations: this.decorationEmitter.event,
            provideFileDecoration: uri => {
                const b = this.binding(uri);
                const def = b && this.store.get(b.connectionId);
                if (!def || !def.color) {
                    return undefined;
                }
                return new vscode.FileDecoration(undefined, def.name,
                    new vscode.ThemeColor(`db4code.connection.${def.color}`));
            },
        }));

        this.createStatusBar();
        c.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => this.updateStatusBar()));
        c.subscriptions.push(vscode.workspace.onDidCloseTextDocument(doc => {
            if (doc.uri.scheme === VALUE_SCHEME) {
                this.valueDocs.delete(doc.uri.toString());
                return;
            }
            const b = this.binding(doc.uri);
            const l = b && this.peekLive(b);
            // an open transaction is handled when its tab closes (consoleClosed), not here
            if (l && !this.running.has(doc.uri.toString()) && !l.session.txState(doc.uri.toString()).open) {
                l.session.closeConsole(doc.uri.toString());
            }
        }));
        c.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(e => {
            for (const tab of e.closed) {
                const uri = tab.input instanceof vscode.TabInputText ? tab.input.uri : null;
                if (!uri || !this.binding(uri)) {
                    continue;
                }
                const stillOpen = vscode.window.tabGroups.all.some(g => g.tabs.some(t =>
                    t.input instanceof vscode.TabInputText && t.input.uri.toString() === uri.toString()));
                if (!stillOpen) {
                    this.consoleClosed(uri).catch(err => this.log(`Closing console: ${err && err.message}`));
                }
            }
        }));
        c.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('db4code')) {
                this.results.setSettings({ nullDisplay: config().nullDisplay });
            }
        }));
        if (this.wsFile) {
            const watcher = vscode.workspace.createFileSystemWatcher(
                new vscode.RelativePattern(path.dirname(path.dirname(this.wsFile.file)), '.vscode/db4code.json'));
            const changed = () => this.connectionsChanged();
            watcher.onDidChange(changed);
            watcher.onDidCreate(changed);
            watcher.onDidDelete(changed);
            c.subscriptions.push(watcher);
        }
    }

    codeLenses(doc) {
        // unbound files get lenses too: the first Run asks for the connection
        const b = this.binding(doc.uri);
        const def = b ? this.store.get(b.connectionId) : null;
        const lex = getDialect(def ? def.dialect : undefined).lex;
        const text = doc.getText();
        return split(text, lex).slice(0, MAX_LENSES).flatMap(s => {
            const range = new vscode.Range(s.line, 0, s.line, 0);
            return [
                new vscode.CodeLens(range, { title: '$(play) Run', command: 'db4code.runStatement',
                    arguments: [doc.uri.toString(), s.start] }),
                new vscode.CodeLens(range, { title: 'Explain', command: 'db4code.explainStatement',
                    arguments: [doc.uri.toString(), s.start] }),
            ];
        });
    }

    async dispose() {
        try {
            this.history.flush();
        } catch {
            // nothing to do when global storage is gone
        }
        await Promise.all([...this.lives.values()].map(l => l.session.disconnect().catch(() => {})));
    }
}

function activate(context) {
    ext = new Extension(context);
    ext.register();
    return { _testing: ext }; // used by the VS Code smoke test only
}

function deactivate() {
    return ext ? ext.dispose() : undefined;
}

module.exports = { activate, deactivate };
