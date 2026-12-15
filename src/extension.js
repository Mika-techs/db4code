'use strict';
// Activation, commands, providers and status bar. Database work happens in the plain-Node modules; this file only
// connects them to VS Code.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { ConnectionStore, parseDatabaseClientConfig, schemaVisible } = require('./connections');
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
const { openDiagram } = require('./erd');
const { openTableEditor, activeTableEditor, tableEditorsOf, VIEW_TYPE: TABLE_VIEW } = require('./table-editor');

const BINDINGS_KEY = 'db4code.bindings';
const PARAMS_KEY = 'db4code.paramValues';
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
        this.lives = new Map(); // connection id -> { def, session, meta }
        this.history = new History(path.join(context.globalStorageUri.fsPath, 'history.json'),
            { max: config().historyMax });
        this.lastRunUri = null;
        this.running = new Set(); // console keys with a running statement
        this.lensEmitter = new vscode.EventEmitter();
        this.decorationEmitter = new vscode.EventEmitter();
        this.explorer = new ExplorerProvider({
            connections: () => this.store.list(),
            live: id => this.live(id),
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

    live(id) {
        let l = this.lives.get(id);
        if (!l) {
            const def = this.store.get(id);
            if (!def) {
                throw new Error('Connection not found. It may have been deleted.');
            }
            const dialect = getDialect(def.dialect);
            const session = new Session(def, dialect, {
                secret: kind => this.store.secret(kind, id),
                askPassword: d => this.askPassword(d),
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
            this.lives.set(id, l);
        }
        return l;
    }

    async dropLive(id) {
        const l = this.lives.get(id);
        if (l) {
            this.lives.delete(id);
            await l.session.disconnect().catch(() => {});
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
        let schema;
        if (def) {
            schema = await this.pickSchema(def, { otherConnection: true, current: current.schema });
            if (schema === OTHER_CONNECTION) {
                def = null;
            }
        }
        if (!def) {
            def = await this.pickConnection('Connection for this file');
            if (!def) {
                return null;
            }
            schema = await this.pickSchema(def);
        }
        if (schema === undefined) {
            return null;
        }
        const b = { connectionId: def.id, schema };
        await this.setBinding(uri, b);
        return b;
    }

    /**
     * Schema chosen by the user; '' for the connection's default, undefined when cancelled, OTHER_CONNECTION when
     * `opts.otherConnection` offered that and it was chosen.
     */
    async pickSchema(def, opts = {}) {
        const { meta, session } = this.live(def.id);
        // connect first: a password prompt would replace (and cancel) an open quick pick
        try {
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: `Connecting to ${def.name}` },
                () => session.connect());
        } catch (err) {
            if (!err || !err.userCancelled) {
                const reason = session.dialect.describeError(err).message;
                vscode.window.showErrorMessage(`Cannot connect to "${def.name}": ${reason}`);
            }
            return undefined;
        }
        const items = vscode.window.createQuickPick();
        items.placeholder = `Schema on "${def.name}"`;
        items.busy = true;
        const top = opts.otherConnection
            ? [{ label: '$(plug) Other connection…', schema: OTHER_CONNECTION },
                { label: '', kind: vscode.QuickPickItemKind.Separator }]
            : [];
        const describe = name => [name === def.database ? 'default' : '', name === opts.current ? 'current' : '']
            .filter(Boolean).join(', ');
        items.items = [...top, { label: def.database || '(none)', description: 'default', schema: def.database || '' }];
        items.show();
        meta.schemas().then(list => {
            const schemas = list.filter(s => schemaVisible(def.schemaFilter, s.name))
                .map(s => ({ label: s.name, description: describe(s.name), schema: s.name }));
            items.items = [...top, ...schemas];
            const cur = schemas.find(s => s.schema === opts.current);
            if (cur) {
                items.activeItems = [cur];
            }
            items.busy = false;
        }, err => {
            items.busy = false;
            items.placeholder = this.live(def.id).session.dialect.describeError(err).message;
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
        await this.setBinding(uri, { connectionId: def.id, schema: schema || def.database || '' });
        const doc = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(doc);
        const end = doc.positionAt(doc.getText().length);
        editor.selection = new vscode.Selection(end, end);
        return editor;
    }

    /**
     * Runs from an editor. `mode`: 'statement' (cursor or selection), 'script' (all, or the selection), 'explain'.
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
        const l = this.live(b.connectionId);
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
        if (!statements) {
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
                explain: mode === 'explain',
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
                            uri: key, connectionId: b.connectionId, schema: b.schema || undefined, sql: e.sql,
                            orderBy: [], where: '',
                        };
                    }
                },
                record: e => {
                    if (settings.historyMax > 0) {
                        this.history.max = settings.historyMax;
                        this.history.add({ ...e, connectionId: b.connectionId, schema: b.schema });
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
            await this.live(b.connectionId).session.cancel(uri.toString());
        } catch (err) {
            const reason = this.live(b.connectionId).session.dialect.describeError(err).message;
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
        const l = this.live(spec.connectionId);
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
        } else if (msg.type === 'fetchMore') {
            await this.refetch(msg.resultId, true);
        } else if (msg.type === 'refetch') {
            await this.refetch(msg.resultId, false, msg.orderBy, msg.where);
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
            const l = this.lives.get(b.connectionId);
            const status = l ? l.session.status : 'disconnected';
            const icon = status === 'error' ? '$(error)' : status === 'connecting' ? '$(loading~spin)' : '$(database)';
            this.connItem.text = `${icon} ${def.name}${b.schema ? ': ' + b.schema : ''}`;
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
        const l = b && this.lives.get(b.connectionId);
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
        return { key: editor.document.uri.toString(), session: this.live(b.connectionId).session, def: b };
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
        const l = b && this.lives.get(b.connectionId);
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
        const n = l.session.pendingTotal();
        if (n > 0) {
            const go = await vscode.window.showWarningMessage(
                `"${l.def.name}" has ${n} uncommitted statement${n === 1 ? '' : 's'}.`,
                { modal: true, detail: 'Disconnecting rolls them back.' }, 'Disconnect');
            if (go !== 'Disconnect') {
                return false;
            }
        }
        await l.session.disconnect();
        return true;
    }

    // ---------------------------------------------------------------- explorer actions

    defOf(node) {
        return node && node.connId ? this.store.get(node.connId) : null;
    }

    /** URI of the read-only DDL document of an object. */
    ddlUri(def, kind, schema, name) {
        const query = new URLSearchParams({ c: def.id, k: kind, s: schema, n: name }).toString();
        return vscode.Uri.from({ scheme: DDL_SCHEME, path: `/${def.name}/${schema}.${name}.sql`, query });
    }

    async showDdl(node) {
        const uri = this.ddlUri(this.defOf(node), node.kind, node.schema, node.name);
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: true });
    }

    async provideDdl(uri) {
        const q = new URLSearchParams(uri.query);
        const l = this.live(q.get('c'));
        try {
            return await l.session.dialect.showCreate(await l.session.metaDb(), q.get('k'), q.get('s'), q.get('n'));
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
        const l = this.live(node.connId);
        if (node.kind.startsWith('connection')) {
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

    /** After DDL: drop cached metadata of the schema (all schemas when none given) and refresh the tree. */
    schemaChanged(connId, schema) {
        const l = this.lives.get(connId);
        if (l) {
            l.meta.invalidate(schema);
        }
        this.explorer.refresh();
    }

    openTable(def, schema, table, kind) {
        return openTableEditor(this, def, schema, table, kind);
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
        const { session } = this.live(def.id);
        const d = session.dialect;
        let done = 0;
        try {
            for (const n of list) {
                const sql = action === 'truncate' ? d.truncateStatement(n.schema, n.name)
                    : d.dropStatement(n.kind, n.schema, n.name);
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
                this.schemaChanged(def.id, list.some(n => n.kind === 'schema') ? undefined : sch);
            }
        }
        if (done === list.length) {
            vscode.window.setStatusBarMessage(`${verb === 'Drop' ? 'Dropped' : 'Truncated'} ${what}.`, 4000);
        }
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
            vscode.window.showWarningMessage('No MySQL or MariaDB connections found in that file.');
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

    async showHistory() {
        const qp = vscode.window.createQuickPick();
        qp.placeholder = 'Search query history';
        qp.matchOnDetail = true;
        const runBtn = { iconPath: new vscode.ThemeIcon('play'), tooltip: 'Run again' };
        const names = new Map(this.store.list().map(d => [d.id, d.name]));
        qp.items = this.history.search('').filter(e => names.has(e.connectionId)).slice(0, 2000).map(e => ({
            label: `${e.ok ? '' : '$(error) '}${firstLine(e.sql)}`,
            description: `${names.get(e.connectionId)}${e.schema ? ': ' + e.schema : ''}` +
                ` · ${new Date(e.time).toLocaleString()}` +
                `${e.ms != null ? ` · ${e.ms} ms` : ''}${e.rows != null ? ` · ${e.rows} rows` : ''}`,
            detail: e.sql.replace(/\s+/g, ' ').slice(0, 300),
            buttons: [runBtn],
            entry: e,
        }));
        const open = async (entry, runIt) => {
            qp.hide();
            const def = this.store.get(entry.connectionId);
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
                this.live(node.connId).meta.invalidate();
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
        reg('db4code.generateSelect', async node => {
            const def = this.defOf(node);
            const { meta, session } = this.live(def.id);
            const cols = (await meta.forTable(node.schema, node.name, 'columns')).map(x => x.name);
            await this.newConsole(def, node.schema, session.dialect.selectFrom(node.schema, node.name, cols) + ';\n');
        });
        reg('db4code.showDdl', node => this.showDdl(node));
        reg('db4code.copyName',
            node => vscode.env.clipboard.writeText(node.kind === 'schema' ? node.schema : node.name));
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
        for (const action of ['editCell', 'addRow', 'cloneRow', 'deleteRows', 'setNull', 'setDefault', 'loadFile',
            'revertSelected', 'submit']) {
            reg(`db4code.table.${action}`, () => {
                const ed = activeTableEditor();
                if (ed) {
                    ed.request({ type: 'menu', action });
                }
            });
        }
        reg('db4code.modifyTable', node => openDesigner(this, this.defOf(node), node.schema, node.name));
        reg('db4code.newTable', node => openDesigner(this, this.defOf(node), node.schema, null));
        reg('db4code.erDiagram', (node, nodes) => {
            const list = this.nodesOf(node, nodes).filter(n => n.kind === 'table' || n.kind === 'view')
                .filter(n => n.schema === node.schema);
            const selected = node.kind === 'table' || node.kind === 'view' ? list.map(n => n.name) : null;
            return openDiagram(this, this.defOf(node), node.schema, selected);
        });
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
            const l = b && this.lives.get(b.connectionId);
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
