'use strict';
// Import Data: an editor tab that maps the fields of a CSV file to the columns of a table, previews the first rows
// and imports in batches.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { webviewHtml } = require('./webview-html');
const { previewCsv, importCsv } = require('./csv');

const SAMPLE_BYTES = 64 * 1024;
let counter = 0;

class CsvImport {
    /** @param {object} host  the extension: extensionUri, liveOf(def), schemaChanged(), log() */
    constructor(host, def, schema, table, file) {
        this.host = host;
        this.def = def;
        this.schema = schema;
        this.table = table;
        this.file = file;
        this.key = `db4code-import:${def.id}/${++counter}`;
        this.running = false;
        this.cancelled = false;
        const media = vscode.Uri.joinPath(host.extensionUri, 'media');
        this.panel = vscode.window.createWebviewPanel('db4code.csvImport', `Import into ${table}`,
            vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
        const webview = this.panel.webview;
        const uriOf = f => webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
        webview.html = webviewHtml(webview, uriOf, {
            title: 'Import CSV',
            styles: ['common.css', 'grid.css', 'csv-import.css'],
            scripts: ['grid.js', 'csv-import.js'],
            body: '<div id="app"></div>',
        });
        webview.onDidReceiveMessage(msg => this.onMessage(msg).catch(err => this.post({ type: 'error',
            text: this.session.dialect.describeError(err).message })));
        this.panel.onDidDispose(() => {
            this.cancelled = true;
            this.session.closeConsole(this.key).catch(() => {});
        });
    }

    get session() {
        return this.host.liveOf(this.def).session;
    }

    post(msg) {
        this.panel.webview.postMessage(msg);
    }

    sample() {
        const fd = fs.openSync(this.file, 'r');
        try {
            const buf = Buffer.alloc(SAMPLE_BYTES);
            const n = fs.readSync(fd, buf, 0, SAMPLE_BYTES, 0);
            return buf.subarray(0, n);
        } finally {
            fs.closeSync(fd);
        }
    }

    async onMessage(msg) {
        if (msg.type === 'ready') {
            const columns = await this.host.liveOf(this.def).meta.forTable(this.schema, this.table, 'columns');
            const pv = previewCsv(this.sample(), { encoding: 'utf8' });
            this.post({
                type: 'init',
                file: path.basename(this.file),
                table: `${this.schema}.${this.table}`,
                columns: columns.map(c => ({ name: c.name, type: c.type, nullable: c.nullable,
                    defaultValue: c.defaultValue, autoIncrement: Boolean(c.autoIncrement), generated: c.generated })),
                format: { encoding: 'utf8', separator: pv.separator, header: pv.looksLikeHeader },
                rows: pv.rows,
                readOnly: this.def.readOnly,
            });
        } else if (msg.type === 'format') {
            const pv = previewCsv(this.sample(), msg.format);
            this.post({ type: 'preview', rows: pv.rows });
        } else if (msg.type === 'import') {
            await this.run(msg);
        } else if (msg.type === 'cancel') {
            this.cancelled = true;
        }
    }

    async run(msg) {
        if (this.running || this.def.readOnly) {
            return;
        }
        if (this.def.production) {
            const go = await vscode.window.showWarningMessage(
                `Import ${path.basename(this.file)} into ${this.schema}.${this.table}?`,
                { modal: true, detail: `"${this.def.name}" is a production connection.` }, 'Import');
            if (go !== 'Import') {
                return;
            }
        }
        this.running = true;
        this.cancelled = false;
        this.post({ type: 'running', running: true });
        const started = Date.now();
        let res;
        try {
            res = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `Importing into ${this.table}`,
                cancellable: true,
            }, (progress, token) => {
                token.onCancellationRequested(() => {
                    this.cancelled = true;
                });
                let lastPct = 0;
                return importCsv({
                    session: this.session,
                    key: this.key,
                    schema: this.schema,
                    table: this.table,
                    file: this.file,
                    format: msg.format,
                    mapping: msg.mapping,
                    emptyAsNull: msg.emptyAsNull,
                    batchSize: msg.batchSize,
                    onError: msg.onError,
                    isCancelled: () => this.cancelled,
                    onProgress: n => {
                        const pct = n.total ? Math.floor(n.bytes / n.total * 100) : 100;
                        progress.report({ increment: pct - lastPct, message: `${n.inserted} rows` });
                        lastPct = pct;
                        this.post({ type: 'progress', ...n });
                    },
                });
            });
            this.host.log(`${this.def.name}: imported ${res.inserted} rows into ${this.schema}.${this.table}` +
                (res.failed ? ` (${res.failed} failed)` : ''));
            vscode.window.setStatusBarMessage(`Imported ${res.inserted} rows into ${this.table}.`, 5000);
        } finally {
            this.running = false;
            this.post({ type: 'running', running: false });
        }
        // after "running: false", which redraws the status line
        this.post({ type: 'done', ...res, ms: Date.now() - started });
    }
}

function openCsvImport(host, def, schema, table, file) {
    return new CsvImport(host, def, schema, table, file);
}

module.exports = { openCsvImport };
