'use strict';
// Table designer: an editor tab with the columns, indexes, foreign keys and options of one table (or a new one).
// Apply shows the generated ALTER TABLE / CREATE TABLE statements first; they run one after the other.

const vscode = require('vscode');
const { webviewHtml } = require('./webview-html');
const { firstLine } = require('./runner');

const VIEW_TYPE = 'db4code.designer';

const designers = new Map(); // connection id + schema + table -> Designer
let counter = 0;

class Designer {
    /**
     * @param {object} host  the extension: extensionUri, live(id), config(), log(), copyThroughWebview(),
     *                       copyAnswered(), newConsole(), schemaChanged(connId, schema)
     */
    constructor(host, def, schema, table) {
        this.host = host;
        this.def = def;
        this.schema = schema;
        this.table = table; // null for a new table
        this.id = table ? designerId(def.id, schema, table) : `new:${++counter}`;
        this.key = `db4code-designer:${def.id}/${++counter}`;
        this.orig = null;
        this.plan = null;
        this.busy = false;
        const media = vscode.Uri.joinPath(host.extensionUri, 'media');
        this.panel = vscode.window.createWebviewPanel(VIEW_TYPE, table ? `${table} (design)` : 'New Table',
            vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
        const webview = this.panel.webview;
        const uriOf = f => webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
        webview.html = webviewHtml(webview, uriOf, {
            title: 'Table Designer',
            styles: ['common.css', 'designer.css'],
            scripts: ['designer.js'],
            body: '<div id="app"></div>',
        });
        webview.onDidReceiveMessage(msg => this.onMessage(msg).catch(err => this.showError(err)));
        this.panel.onDidDispose(() => {
            if (designers.get(this.id) === this) {
                designers.delete(this.id);
            }
            this.session.closeConsole(this.key).catch(() => {});
        });
    }

    get session() {
        return this.host.live(this.def.id).session;
    }

    post(msg) {
        this.panel.webview.postMessage(msg);
    }

    request(msg) {
        this.post(msg);
    }

    showError(err) {
        if (!(err && err.userCancelled)) {
            this.post({ type: 'error', text: this.session.dialect.describeError(err).message });
        }
    }

    async onMessage(msg) {
        switch (msg.type) {
            case 'ready':
                await this.load();
                break;
            case 'reload':
                if (msg.pending) {
                    const go = await vscode.window.showWarningMessage(
                        `Discard ${msg.pending} change${msg.pending === 1 ? '' : 's'} and reload?`,
                        { modal: true }, 'Discard');
                    if (go !== 'Discard') {
                        return;
                    }
                }
                await this.load();
                break;
            case 'preview':
                this.preview(msg.model);
                break;
            case 'execute':
                await this.execute(msg.id);
                break;
            case 'cancelPreview':
                this.plan = null;
                break;
            case 'copySql':
                if (this.plan) {
                    await this.host.copyThroughWebview(this.plan.text, this);
                }
                break;
            case 'openConsole':
                if (this.plan) {
                    await this.host.newConsole(this.def, this.schema, this.plan.text + '\n');
                }
                break;
            case 'copyReady':
            case 'copied':
                this.host.copyAnswered(msg);
                break;
        }
    }

    async load() {
        const { session, meta } = this.host.live(this.def.id);
        const d = session.dialect;
        const db = await session.metaDb();
        this.orig = this.table ? await d.loadTableModel(db, this.schema, this.table) : d.newTableModel(this.schema);
        const tables = (await meta.level(this.schema, 'tables').catch(() => [])).map(t => t.name);
        const reason = this.def.readOnly ? `"${this.def.name}" is a read-only connection; changes cannot be applied.`
            : '';
        this.post({
            type: 'init',
            model: this.orig,
            connection: this.def.name,
            readOnly: Boolean(reason),
            reason,
            tables,
            fkRules: d.fkRules,
            indexKinds: d.indexKinds,
        });
    }

    preview(model) {
        if (this.def.readOnly) {
            return;
        }
        const d = this.session.dialect;
        const res = d.designStatements(this.orig.isNew ? null : this.orig, { ...model, schema: this.schema });
        if (res.errors.length) {
            this.post({ type: 'invalid', errors: res.errors });
            return;
        }
        if (!res.statements.length) {
            this.post({ type: 'invalid', errors: ['Nothing changed.'] });
            return;
        }
        this.plan = {
            id: Date.now(),
            statements: res.statements,
            text: res.statements.map(s => s.sql + ';').join('\n\n'),
            newName: model.name.trim(),
        };
        this.post({
            type: 'preview', id: this.plan.id, text: this.plan.text, count: res.statements.length,
            production: this.def.production, connection: this.def.name,
        });
    }

    /** Runs the previewed statements in order; DDL commits each one, so a failure leaves the earlier ones done. */
    async execute(id) {
        if (!this.plan || this.plan.id !== id || this.busy) {
            return;
        }
        const plan = this.plan;
        this.plan = null;
        this.busy = true;
        let done = 0;
        try {
            for (const st of plan.statements) {
                const started = Date.now();
                await this.session.change(this.key, st.sql);
                done++;
                if (this.host.config().log !== 'off') {
                    this.host.log(`${this.def.name} (${Date.now() - started} ms): ${firstLine(st.sql)}`);
                }
            }
        } catch (err) {
            const reason = this.session.dialect.describeError(err).message;
            this.post({ type: 'error', text: `Statement ${done + 1} of ${plan.statements.length} failed: ${reason}` +
                (done ? `\nThe ${done} statement${done === 1 ? '' : 's'} before it ran and stay applied.` : '') });
            this.host.schemaChanged(this.def.id, this.schema);
            if (done && this.table) {
                await this.load().catch(() => {});
            }
            return;
        } finally {
            this.busy = false;
        }
        this.host.schemaChanged(this.def.id, this.schema);
        // a new or renamed table: the designer now shows the table under its name
        if (designers.get(this.id) === this) {
            designers.delete(this.id);
        }
        this.table = plan.newName;
        this.id = designerId(this.def.id, this.schema, this.table);
        designers.set(this.id, this);
        this.panel.title = `${this.table} (design)`;
        vscode.window.setStatusBarMessage(`Applied to ${this.schema}.${this.table}.`, 4000);
        await this.load();
        this.post({ type: 'applied' });
    }
}

function designerId(connId, schema, table) {
    return `${connId}\0${schema}\0${table}`;
}

/** Opens the designer of a table (or a new table when `table` is null), or shows it when it is open. */
function openDesigner(host, def, schema, table) {
    const existing = table ? designers.get(designerId(def.id, schema, table)) : null;
    if (existing) {
        existing.panel.reveal();
        return existing;
    }
    const d = new Designer(host, def, schema, table);
    designers.set(d.id, d);
    return d;
}

module.exports = { openDesigner, VIEW_TYPE };
