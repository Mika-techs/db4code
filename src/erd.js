'use strict';
// ER diagram: an editor tab with the tables of a schema (or a selection) and their relations. Declared foreign keys
// come from the metadata; virtual relations are added by the user and kept per connection. Table positions are kept
// per diagram.

const vscode = require('vscode');
const fs = require('fs');
const { webviewHtml } = require('./webview-html');
const { pickTables, buildDiagram, diagramKey } = require('./erd-model');

const VIEW_TYPE = 'db4code.erd';
const VIRTUAL_KEY = 'db4code.virtualRelations';
const POSITIONS_KEY = 'db4code.erdPositions';
// edge routes from the last automatic layout, used as long as both tables of an edge stay where ELK put them
const ROUTES_KEY = 'db4code.erdRoutes';

class Diagram {
    /**
     * @param {object} host  the extension: extensionUri, context, live(id), openTable(def, schema, table, kind)
     * @param {string[]|null} selected  tables picked in the explorer, or null for the whole schema
     */
    constructor(host, def, schema, selected) {
        this.host = host;
        this.def = def;
        this.schema = schema;
        this.selected = selected;
        this.tables = [];
        this.key = '';
        this.data = null;
        const media = vscode.Uri.joinPath(host.extensionUri, 'media');
        const title = selected && selected.length === 1 ? `${selected[0]} (diagram)` : `${schema} (diagram)`;
        this.panel = vscode.window.createWebviewPanel(VIEW_TYPE, title, vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
        const webview = this.panel.webview;
        const uriOf = f => webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
        webview.html = webviewHtml(webview, uriOf, {
            title: 'ER Diagram',
            styles: ['common.css', 'erd.css'],
            scripts: ['vendor/elk.bundled.js', 'erd-layout.js', 'erd.js'],
            body: '<div id="app"></div>',
        });
        webview.onDidReceiveMessage(msg => this.onMessage(msg).catch(err => {
            if (!(err && err.userCancelled)) {
                this.post({ type: 'error', text: this.host.liveOf(this.def).session.dialect.describeError(err)
                    .message });
            }
        }));
    }

    get state() {
        return this.host.context.globalState;
    }

    post(msg) {
        this.panel.webview.postMessage(msg);
    }

    virtualAll() {
        return this.state.get(VIRTUAL_KEY) || {};
    }

    /** What virtual relations and positions are kept under: the connection, and for PostgreSQL its database. */
    scopeKey() {
        return this.host.liveOf(this.def).session.hasDatabases ? `${this.def.id}\0${this.def.database}` : this.def.id;
    }

    virtual() {
        return this.virtualAll()[this.scopeKey()] || [];
    }

    async setVirtual(list) {
        await this.state.update(VIRTUAL_KEY, { ...this.virtualAll(), [this.scopeKey()]: list });
    }

    async onMessage(msg) {
        switch (msg.type) {
            case 'ready':
                await this.load(false);
                break;
            case 'refresh':
                this.host.liveOf(this.def).meta.invalidate(this.schema);
                await this.load(true);
                break;
            case 'positions': {
                const all = this.state.get(POSITIONS_KEY) || {};
                await this.state.update(POSITIONS_KEY, { ...all, [this.key]: msg.positions });
                const routes = this.state.get(ROUTES_KEY) || {};
                await this.state.update(ROUTES_KEY, { ...routes, [this.key]: msg.routes || {} });
                break;
            }
            case 'resetLayout': {
                for (const key of [POSITIONS_KEY, ROUTES_KEY]) {
                    const all = { ...(this.state.get(key) || {}) };
                    delete all[this.key];
                    await this.state.update(key, all);
                }
                break;
            }
            case 'addRelation':
                await this.addRelation(msg.from);
                break;
            case 'removeRelation': {
                const list = this.virtual().slice();
                if (msg.index >= 0 && msg.index < list.length) {
                    list.splice(msg.index, 1);
                    await this.setVirtual(list);
                    await this.load(true);
                }
                break;
            }
            case 'openTable':
                this.host.openTable(this.def, this.schema, msg.table, msg.view ? 'view' : 'table');
                break;
            case 'export':
                await this.exportImage(msg);
                break;
        }
    }

    async loadMeta() {
        const { meta } = this.host.liveOf(this.def);
        const level = name => meta.level(this.schema, name);
        const [tableInfo, columns, indexes, foreignKeys] = await Promise.all([
            level('tables'), level('columns'), level('indexes'), level('foreignKeys'),
        ]);
        return { tableInfo, columns, indexes, foreignKeys };
    }

    /** Loads metadata and sends the diagram; `keep` keeps the webview's current view (zoom, positions). */
    async load(keep) {
        const m = await this.loadMeta();
        const virtual = this.virtual();
        const relations = [
            ...m.foreignKeys.filter(f => f.refSchema === this.schema),
            ...virtual.filter(v => v.schema === this.schema && v.refSchema === this.schema),
        ];
        this.tables = pickTables(m.tableInfo.map(t => t.name), this.selected, relations);
        this.key = diagramKey(this.scopeKey(), this.schema, this.tables);
        const data = buildDiagram({ schema: this.schema, tables: this.tables, ...m, virtual });
        const positions = (this.state.get(POSITIONS_KEY) || {})[this.key] || {};
        const routes = (this.state.get(ROUTES_KEY) || {})[this.key] || {};
        this.post({ type: keep ? 'data' : 'init', ...data, positions, routes,
            title: `${this.def.name}: ${this.schema}` });
    }

    /** Asks for a virtual relation: from table and columns to the referenced table and columns. */
    async addRelation(fromTable) {
        const m = await this.loadMeta();
        const names = m.tableInfo.map(t => t.name);
        const pickTable = (placeHolder, preferred) => vscode.window.showQuickPick(
            [...(preferred ? [preferred] : []), ...names.filter(n => n !== preferred)], { placeHolder });
        const pickColumns = async (table, placeHolder, count) => {
            const cols = m.columns.filter(c => c.table === table);
            const pk = (m.indexes.find(i => i.table === table && i.primary) || { columns: [] }).columns;
            const items = cols.map(c => ({ label: c.name, description: c.type, picked: count === undefined ? false
                : pk.includes(c.name) && pk.length === count }));
            const picked = await vscode.window.showQuickPick(items, { placeHolder, canPickMany: true });
            return picked && picked.length ? picked.map(p => p.label) : null;
        };
        const table = await pickTable('Table with the referencing column(s)', fromTable);
        if (!table) {
            return;
        }
        const columns = await pickColumns(table, `Referencing column(s) of ${table}`);
        if (!columns) {
            return;
        }
        const refTable = await pickTable('Referenced table');
        if (!refTable) {
            return;
        }
        const refColumns = await pickColumns(refTable,
            `${columns.length} referenced column${columns.length === 1 ? '' : 's'} of ${refTable}`, columns.length);
        if (!refColumns) {
            return;
        }
        if (refColumns.length !== columns.length) {
            vscode.window.showErrorMessage(`${columns.length} column(s) cannot reference ${refColumns.length}.`);
            return;
        }
        await this.setVirtual([...this.virtual(),
            { schema: this.schema, table, columns, refSchema: this.schema, refTable, refColumns }]);
        // a table that was not in a one-table diagram yet comes in through the new relation
        await this.load(true);
    }

    async exportImage(msg) {
        const ext = msg.format === 'png' ? 'png' : 'svg';
        const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        const one = this.selected && this.selected.length === 1 ? '-' + this.selected[0] : '';
        const name = `${this.schema}${one}.${ext}`;
        const target = await vscode.window.showSaveDialog({
            defaultUri: folder ? vscode.Uri.joinPath(folder.uri, name) : undefined,
            filters: ext === 'png' ? { 'PNG image': ['png'] } : { 'SVG image': ['svg'] },
            saveLabel: 'Export',
        });
        if (!target) {
            return;
        }
        const data = ext === 'png' ? Buffer.from(msg.data, 'base64') : Buffer.from(msg.data, 'utf8');
        if (target.scheme === 'file') {
            fs.writeFileSync(target.fsPath, data);
        } else {
            await vscode.workspace.fs.writeFile(target, data);
        }
        vscode.window.setStatusBarMessage(`Exported ${target.path.split('/').pop()}.`, 4000);
    }
}

function openDiagram(host, def, schema, selected) {
    return new Diagram(host, def, schema, selected);
}

module.exports = { openDiagram, VIEW_TYPE, VIRTUAL_KEY };
