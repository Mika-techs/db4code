'use strict';
// Table editor: an editor tab showing the rows of one table. Edits, new rows and deletions stay pending in the
// webview; Submit shows the generated statements, then runs them in one transaction on the editor's own connection.

const vscode = require('vscode');
const fs = require('fs');
const { webviewHtml } = require('./webview-html');
const { fetchPage, firstLine } = require('./runner');
const { sniffMime } = require('./values');
const { rowIdentity, planChanges, previewText, submitPlan, summarize } = require('./editing');

const VIEW_TYPE = 'db4code.tableEditor';
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const PREVIEW_BYTES = 32;

const editors = new Map(); // connection id + schema + table -> TableEditor
let counter = 0;

class TableEditor {
    /**
     * @param {object} host  the extension: extensionUri, live(id), blobs, config(), log(), openValue(), copyAs(),
     *                       copyThroughWebview(), copyAnswered()
     * @param {object} def  connection definition
     * @param {string} schema
     * @param {string} table
     * @param {'table'|'view'} kind
     * @param {{where?: string}} [opts]  where: the first load's filter (following a foreign key)
     */
    constructor(host, def, schema, table, kind, opts = {}) {
        this.host = host;
        this.def = def;
        this.schema = schema;
        this.table = table;
        this.kind = kind;
        this.id = editorId(def, schema, table);
        this.key = `db4code-table:${def.id}/${++counter}`; // the editor's own server connection
        this.columns = [];
        this.identity = null;
        this.editable = false;
        this.sql = '';
        this.orderBy = [];
        this.where = opts.where || '';
        this.loaded = 0;
        this.pending = []; // the webview's pending changes, mirrored for closing the tab
        this.plan = null;
        this.plans = 0;
        this.busy = false;
        this.fileBlobs = new Map(); // ref -> Buffer loaded from a file, until submitted or reloaded
        this.fileCount = 0;

        const media = vscode.Uri.joinPath(host.extensionUri, 'media');
        this.panel = vscode.window.createWebviewPanel(VIEW_TYPE, table, vscode.ViewColumn.Active, {
            enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media],
        });
        const webview = this.panel.webview;
        const uriOf = f => webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
        webview.html = webviewHtml(webview, uriOf, {
            title: table,
            styles: ['common.css', 'grid.css', 'edits.css', 'table-editor.css'],
            scripts: ['grid.js', 'aggregate.js', 'edits.js', 'table-editor.js'],
            body: '<div id="app" data-vscode-context=\'{"preventDefaultContextMenuItems": true}\'></div>',
        });
        webview.onDidReceiveMessage(msg => this.onMessage(msg).catch(err => this.showError(err)));
        this.panel.onDidDispose(() => this.disposed().catch(err => host.log(`Closing table editor: ${err}`)));
    }

    get session() {
        return this.host.liveOf(this.def).session;
    }

    post(msg) {
        this.panel.webview.postMessage(msg);
    }

    /** Sends a request to the webview (menu actions, copy). */
    request(msg) {
        this.post(msg);
    }

    showError(err) {
        if (err && err.userCancelled) {
            return;
        }
        const text = this.session.dialect.describeError(err).message;
        this.post({ type: 'message', level: 'error', text });
    }

    logSql(sql, ms) {
        const mode = this.host.config().log;
        if (mode !== 'off') {
            this.host.log(`${this.def.name} (${ms} ms): ${mode === 'all' ? sql : firstLine(sql)}`);
        }
    }

    async onMessage(msg) {
        const pageSize = this.host.config().pageSize;
        switch (msg.type) {
            case 'ready':
                await this.init();
                break;
            case 'fetchMore':
                await this.load(msg.offset, pageSize);
                break;
            case 'refetch':
                if (!(await this.discardOk(msg.pending))) {
                    this.post({ type: 'refetchCancelled', orderBy: this.orderBy, where: this.where });
                    return;
                }
                this.orderBy = msg.orderBy || [];
                this.where = msg.where || '';
                await this.load(0, pageSize);
                break;
            case 'reload':
                if (await this.discardOk(msg.pending)) {
                    this.host.liveOf(this.def).meta.invalidateTable(this.schema);
                    await this.init();
                }
                break;
            case 'pending':
                this.pending = msg.changes || [];
                break;
            case 'submit':
                this.prepare(msg.changes);
                break;
            case 'confirmSubmit':
                await this.submit(msg.id);
                break;
            case 'cancelSubmit':
                this.plan = null;
                break;
            case 'copySql':
                if (this.plan) {
                    await this.host.copyThroughWebview(this.plan.text, this);
                }
                break;
            case 'loadFile':
                await this.loadFile(msg.rowId, msg.col);
                break;
            case 'openValue': {
                const col = this.columns[msg.col];
                const canLoad = this.editable && col && col.editKind !== 'none' && col.editKind !== 'bits';
                await this.host.openValue(msg.cell, msg.column, msg.row,
                    canLoad ? () => this.loadFile(msg.rowId, msg.col) : null);
                break;
            }
            case 'copyData':
                await this.host.copyAs(msg, this);
                break;
            case 'navigate':
                await this.host.followKey({ def: this.def, schema: this.schema, table: this.table,
                    column: msg.column, values: msg.values, direction: msg.direction, report: this });
                break;
            case 'copyReady':
            case 'copied':
                this.host.copyAnswered(msg);
                break;
        }
    }

    /** Loads the table's columns and keys, tells the webview what can be edited, and loads the first page. */
    async init() {
        const { meta, session } = this.host.liveOf(this.def);
        const d = session.dialect;
        const [columns, indexes] = await Promise.all([
            meta.forTable(this.schema, this.table, 'columns'),
            meta.forTable(this.schema, this.table, 'indexes'),
        ]);
        if (!columns.length) {
            throw new Error(`${this.schema}.${this.table} was not found. It may have been dropped or renamed.`);
        }
        this.identity = this.kind === 'view' ? null : rowIdentity(columns, indexes);
        let reason = '';
        if (this.def.readOnly) {
            reason = `Read-only: "${this.def.name}" is a read-only connection.`;
        } else if (this.kind === 'view') {
            reason = 'Read-only: views are shown without editing.';
        } else if (!this.identity) {
            reason = `Read-only: ${this.table} has no primary key and no unique key over NOT NULL columns, ` +
                'so changed rows could not be found again.';
        }
        this.editable = !reason;
        const keyCols = this.identity ? this.identity.columns : [];
        this.columns = columns.map(c => ({
            name: c.name,
            type: c.type,
            nullable: c.nullable,
            defaultValue: c.defaultValue,
            autoIncrement: Boolean(c.autoIncrement),
            comment: c.comment,
            editKind: d.editKind(c),
            enumValues: d.enumValues(c.type),
            key: keyCols.includes(c.name),
        }));
        this.sql = d.selectFrom(this.schema, this.table, columns.map(c => c.name));
        this.fileBlobs.clear();
        this.pending = [];
        this.plan = null;
        this.post({
            type: 'init',
            title: `${this.schema}.${this.table}`,
            connection: this.def.name,
            columns: this.columns,
            editable: this.editable,
            reason,
            keyCols,
            settings: { nullDisplay: this.host.config().nullDisplay },
        });
        await this.load(0, Math.max(this.host.config().pageSize, this.loaded));
    }

    /** Shows the rows matching `where` (following a foreign key into an editor that is open already). */
    async applyWhere(where) {
        this.panel.reveal();
        if (where === this.where || !(await this.discardOk(this.pending.length))) {
            return;
        }
        this.where = where;
        await this.load(0, this.host.config().pageSize);
    }

    /** Asks before reloading over pending changes. */
    async discardOk(pending) {
        if (!pending) {
            return true;
        }
        const go = await vscode.window.showWarningMessage(
            `Discard ${pending} pending change${pending === 1 ? '' : 's'} in ${this.schema}.${this.table}?`,
            { modal: true, detail: 'Reloading throws away what was not submitted.' }, 'Discard');
        return go === 'Discard';
    }

    async load(offset, limit) {
        if (this.busy) {
            return;
        }
        this.setBusy(true);
        try {
            await fetchPage({
                session: this.session,
                key: this.key,
                resultId: 'table',
                sql: this.sql,
                offset,
                orderBy: this.orderBy,
                where: this.where,
                settings: { resultLimit: limit },
                blobs: this.host.blobs,
                emit: e => {
                    if (e.type === 'result-end' && e.rowCount != null) {
                        this.loaded = e.rowCount;
                    }
                    this.post(e);
                },
                logSql: (sql, ms) => this.logSql(sql, ms),
            });
        } finally {
            this.setBusy(false);
        }
    }

    setBusy(on) {
        this.busy = on;
        this.post({ type: 'busy', busy: on });
    }

    planFor(changes) {
        return planChanges({
            dialect: this.session.dialect,
            schema: this.schema,
            table: this.table,
            columns: this.columns,
            key: this.identity ? this.identity.columns : [],
            changes,
            resolveBytes: cell => this.resolveBytes(cell),
        });
    }

    /** Checks the changes and shows the statements they turn into. */
    prepare(changes) {
        if (!this.editable || !changes || !changes.length) {
            return;
        }
        const plan = this.planFor(changes);
        if (plan.errors.length) {
            this.post({ type: 'invalid', errors: plan.errors });
            return;
        }
        this.plan = {
            id: ++this.plans,
            statements: plan.statements,
            text: previewText(plan.statements, this.session.dialect),
            summary: summarize(changes),
        };
        this.post({
            type: 'preview',
            id: this.plan.id,
            text: this.plan.text,
            summary: this.plan.summary,
            count: plan.statements.length,
            title: `${this.schema}.${this.table}`,
            connection: this.def.name,
            production: this.def.production,
        });
    }

    async submit(id) {
        if (!this.plan || this.plan.id !== id || this.busy) {
            return;
        }
        const plan = this.plan;
        this.plan = null;
        this.setBusy(true);
        let res;
        try {
            res = await submitPlan({
                session: this.session, key: this.key, statements: plan.statements,
                logSql: (sql, ms) => this.logSql(sql, ms),
            });
        } finally {
            this.setBusy(false);
        }
        if (!res.ok) {
            this.post({ type: 'submitFailed', rowId: res.rowId, message: res.message });
            return;
        }
        this.fileBlobs.clear();
        this.pending = [];
        this.post({ type: 'submitted', summary: plan.summary });
        vscode.window.setStatusBarMessage(`Submitted to ${this.schema}.${this.table}: ${plan.summary}.`, 4000);
        await this.load(0, Math.max(this.host.config().pageSize, this.loaded));
    }

    /** Full bytes of a byte cell: from a loaded file, from the preview when it is complete, or from the BlobStore. */
    resolveBytes(cell) {
        if (cell.ref && this.fileBlobs.has(cell.ref)) {
            return this.fileBlobs.get(cell.ref);
        }
        if (typeof cell.hex === 'string' && cell.hex.length === cell.size * 2) {
            return Buffer.from(cell.hex, 'hex');
        }
        return cell.ref ? this.host.blobs.get(cell.ref) : null;
    }

    /** Loads a cell value from a file: bytes for binary columns, UTF-8 text otherwise. */
    async loadFile(rowId, colIndex) {
        const col = this.columns[colIndex];
        if (!this.editable || !col || col.editKind === 'none' || col.editKind === 'bits') {
            return;
        }
        const picked = await vscode.window.showOpenDialog({
            canSelectMany: false, openLabel: 'Load', title: `Load ${col.name} from a file`,
        });
        if (!picked || !picked[0]) {
            return;
        }
        const file = picked[0].fsPath;
        const size = fs.statSync(file).size;
        if (size > MAX_FILE_BYTES) {
            vscode.window.showErrorMessage(`The file has ${size} bytes; at most ${MAX_FILE_BYTES} can be loaded.`);
            return;
        }
        const buf = fs.readFileSync(file);
        let cell;
        if (col.editKind === 'bytes') {
            const ref = 'f' + ++this.fileCount;
            this.fileBlobs.set(ref, buf);
            cell = { bin: true, size: buf.length, hex: buf.subarray(0, PREVIEW_BYTES).toString('hex'),
                mime: sniffMime(buf), ref };
        } else {
            try {
                cell = new TextDecoder('utf-8', { fatal: true }).decode(buf);
            } catch {
                vscode.window.showErrorMessage(`${col.name} holds text, and the file is not UTF-8 text.`);
                return;
            }
        }
        this.post({ type: 'setCell', rowId, col: colIndex, cell });
    }

    /**
     * The tab was closed. VS Code cannot stop that, so pending changes are asked about right after (as with an open
     * transaction in a console); no answer discards them.
     */
    async disposed() {
        if (editors.get(this.id) === this) {
            editors.delete(this.id);
        }
        const pending = this.pending;
        this.pending = [];
        if (this.editable && pending.length) {
            const pick = await vscode.window.showWarningMessage(
                `${this.schema}.${this.table} was closed with changes that were not submitted ` +
                `(${summarize(pending)}).`,
                {
                    modal: true,
                    detail: (this.def.production ? `"${this.def.name}" is a production connection. ` : '') +
                        'Closing this dialog without a choice discards them.',
                },
                'Submit', 'Discard');
            if (pick === 'Submit') {
                await this.submitOnClose(pending);
            }
        }
        await this.session.closeConsole(this.key).catch(() => {});
    }

    async submitOnClose(changes) {
        const plan = this.planFor(changes);
        if (plan.errors.length) {
            vscode.window.showErrorMessage(`Not saved: ${plan.errors[0].message}`);
            return;
        }
        const res = await submitPlan({
            session: this.session, key: this.key, statements: plan.statements,
            logSql: (sql, ms) => this.logSql(sql, ms),
        });
        if (res.ok) {
            vscode.window.setStatusBarMessage(`Submitted to ${this.schema}.${this.table}: ${summarize(changes)}.`,
                4000);
        } else {
            vscode.window.showErrorMessage(res.message);
        }
    }
}

/** One editor per table; with PostgreSQL the same schema and table can exist in several databases. */
function editorId(def, schema, table) {
    return `${def.id}\0${def.database || ''}\0${schema}\0${table}`;
}

/**
 * Opens the table editor of a table, or shows it when it is open already. `opts.where` filters the rows (an open
 * editor takes it over after asking about pending changes).
 */
function openTableEditor(host, def, schema, table, kind, opts = {}) {
    const existing = editors.get(editorId(def, schema, table));
    if (existing) {
        if (opts.where !== undefined) {
            existing.applyWhere(opts.where).catch(err => existing.showError(err));
        } else {
            existing.panel.reveal();
        }
        return existing;
    }
    const ed = new TableEditor(host, def, schema, table, kind === 'view' ? 'view' : 'table', opts);
    editors.set(ed.id, ed);
    return ed;
}

/** The table editor whose tab is active, or null. */
function activeTableEditor() {
    for (const ed of editors.values()) {
        if (ed.panel.active) {
            return ed;
        }
    }
    return null;
}

/** Open table editors of a connection (for closing them when the connection is deleted). */
function tableEditorsOf(connId) {
    return [...editors.values()].filter(ed => ed.def.id === connId);
}

module.exports = { openTableEditor, activeTableEditor, tableEditorsOf, VIEW_TYPE };
