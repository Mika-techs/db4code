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
const { runStatements, firstLine } = require('./runner');
const { ExplorerProvider } = require('./explorer');
const { ResultsView } = require('./results-view');
const { openConnectionPanel } = require('./connection-panel');

const BINDINGS_KEY = 'db4code.bindings';
const DDL_SCHEME = 'db4code-ddl';
const DDL_KINDS = new Set(['create', 'alter', 'drop', 'rename', 'truncate']);
const MAX_LENSES = 300;

let ext = null;

function config() {
    const c = vscode.workspace.getConfiguration('db4code');
    return {
        resultLimit: c.get('resultLimit', 500),
        confirmDmlWithoutWhere: c.get('confirmDmlWithoutWhere', true),
        historyMax: c.get('history.maxEntries', 5000),
        log: c.get('log', 'statements'),
        nullDisplay: c.get('nullDisplay', '<null>'),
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
        this.results = new ResultsView(context.extensionUri, msg => this.onResultsMessage(msg));
        this.results.settings = { nullDisplay: config().nullDisplay };
        this.refreshTimer = null;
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

    async chooseBinding(uri) {
        const def = await this.pickConnection('Connection for this file');
        if (!def) {
            return null;
        }
        const schema = await this.pickSchema(def);
        if (schema === undefined) {
            return null;
        }
        const b = { connectionId: def.id, schema };
        await this.setBinding(uri, b);
        return b;
    }

    /** Schema chosen by the user; '' for the connection's default, undefined when cancelled. */
    async pickSchema(def) {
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
        items.items = [{ label: def.database || '(none)', description: 'default', schema: def.database || '' }];
        items.show();
        meta.schemas().then(list => {
            items.items = list.filter(s => schemaVisible(def.schemaFilter, s.name))
                .map(s => ({ label: s.name, description: s.name === def.database ? 'default' : '', schema: s.name }));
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
                confirm: async (message, action) =>
                    (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action,
                emit: e => {
                    if (e.type === 'message') {
                        e.time = new Date().toLocaleTimeString();
                        if (e.sql && DDL_KINDS.has(l.session.dialect.statementKind(tokenize(e.sql, lex)))) {
                            ddl = true;
                        }
                    }
                    this.results.post(e);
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

    async onResultsMessage(msg) {
        if (msg.type === 'cancel') {
            await this.cancel();
        } else if (msg.type === 'copy') {
            await vscode.env.clipboard.writeText(msg.text);
            vscode.window.setStatusBarMessage('Copied.', 2000);
        } else if (msg.type === 'reveal' && this.lastRunUri) {
            const doc = await vscode.workspace.openTextDocument(this.lastRunUri);
            const editor = await vscode.window.showTextDocument(doc);
            const pos = new vscode.Position(Math.min(msg.line, doc.lineCount - 1), 0);
            editor.selection = new vscode.Selection(pos, pos);
            editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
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
        this.context.subscriptions.push(this.connItem, this.runItem);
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
    }

    // ---------------------------------------------------------------- explorer actions

    defOf(node) {
        return node && node.connId ? this.store.get(node.connId) : null;
    }

    async showDdl(node) {
        const def = this.defOf(node);
        const kind = node.kind;
        const query = new URLSearchParams({ c: def.id, k: kind, s: node.schema, n: node.name }).toString();
        const uri = vscode.Uri.from({
            scheme: DDL_SCHEME, path: `/${def.name}/${node.schema}.${node.name}.sql`, query,
        });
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

    async deleteConnection(def) {
        const go = await vscode.window.showWarningMessage(`Delete connection "${def.name}"?`,
            { modal: true, detail: 'Its saved password is removed too. The databases are not touched.' }, 'Delete');
        if (go !== 'Delete') {
            return;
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
            { treeDataProvider: this.explorer, showCollapseAll: true });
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
        reg('db4code.disconnect', node => this.live(node.connId).session.disconnect());
        reg('db4code.reconnect', async node => {
            const l = this.live(node.connId);
            await l.session.disconnect();
            l.meta.invalidate();
            this.explorer.refresh();
        });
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
        reg('db4code.showOutput', () => this.output.show());

        c.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(DDL_SCHEME, {
            provideTextDocumentContent: uri => this.provideDdl(uri),
        }));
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
            const b = this.binding(doc.uri);
            const l = b && this.lives.get(b.connectionId);
            if (l && !this.running.has(doc.uri.toString())) {
                l.session.closeConsole(doc.uri.toString());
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
        const b = this.binding(doc.uri);
        if (!b) {
            return [];
        }
        const def = this.store.get(b.connectionId);
        const lex = getDialect(def.dialect).lex;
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
