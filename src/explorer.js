'use strict';
// Explorer tree: connection → (database →) schema → Tables / Views / Routines / Triggers / Events or Sequences →
// table → Columns / Indexes / Foreign keys / Triggers. The database level exists for PostgreSQL only; each database
// has its own session. Loads lazily through the metadata cache, one query per level and schema.

const vscode = require('vscode');
const { schemaVisible } = require('./connections');

const SCHEMA_FOLDERS = {
    tables: 'Tables', views: 'Views', routines: 'Routines', triggers: 'Triggers', events: 'Events',
    sequences: 'Sequences',
};
const DEFAULT_FOLDERS = ['tables', 'views', 'routines', 'triggers', 'events'];
const TABLE_FOLDERS = [
    { folder: 'columns', label: 'Columns', level: 'columns' },
    { folder: 'indexes', label: 'Indexes', level: 'indexes' },
    { folder: 'foreignKeys', label: 'Foreign keys', level: 'foreignKeys' },
    { folder: 'triggers', label: 'Triggers', level: 'triggers' },
];

function colorIcon(id, color) {
    return color
        ? new vscode.ThemeIcon(id, new vscode.ThemeColor(`db4code.connection.${color}`))
        : new vscode.ThemeIcon(id);
}

class ExplorerProvider {
    /**
     * @param {object} ctx
     * @param {() => object[]} ctx.connections  connection definitions
     * @param {(id: string, database?: string) => {session, meta}} ctx.live  session and metadata cache of a
     *        connection (and database)
     */
    constructor(ctx) {
        this.ctx = ctx;
        this.emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.emitter.event;
    }

    refresh(node) {
        this.emitter.fire(node || undefined);
    }

    getTreeItem(node) {
        return node.item;
    }

    getParent(node) {
        return node.parent || null;
    }

    async getChildren(node) {
        if (!node) {
            return this.ctx.connections().map(def => this.connectionNode(def));
        }
        try {
            return await this.childrenOf(node);
        } catch (err) {
            const live = this.ctx.live(node.connId, node.database);
            const msg = live.session.dialect.describeError(err).message;
            return [this.messageNode(node, err && err.userCancelled ? 'Not connected' : msg, 'error')];
        }
    }

    async childrenOf(node) {
        const { session, meta } = this.ctx.live(node.connId, node.database);
        switch (node.kind) {
            case 'connection': {
                if (session.status === 'error') {
                    // no automatic retry: every retry would refresh the tree and retry again
                    return [this.messageNode(node, `${session.error} (use Reconnect to retry)`, 'error')];
                }
                await session.connect();
                if (session.hasDatabases) {
                    const dbs = (await meta.databases()).filter(d => schemaVisible(node.def.databaseFilter, d.name)
                        || d.name === session.database);
                    return dbs.map(d => this.node(node, 'database', d.name, {
                        database: d.name,
                        label: d.name,
                        icon: new vscode.ThemeIcon('database'),
                        collapsible: true,
                        description: d.name === session.database ? 'default' : '',
                    }));
                }
                const schemas = (await meta.schemas()).filter(s => schemaVisible(node.def.schemaFilter, s.name));
                return schemas.map(s => this.node(node, 'schema', s.name, {
                    schema: s.name,
                    label: s.name,
                    icon: new vscode.ThemeIcon('symbol-namespace'),
                    collapsible: true,
                    description: s.name === node.def.database ? 'default' : '',
                }));
            }
            case 'database': {
                if (session.status === 'error') {
                    // as for connections: a failed database is retried by Refresh, not by every tree refresh
                    return [this.messageNode(node, `${session.error} (use Refresh to retry)`, 'error')];
                }
                await session.connect();
                const schemas = (await meta.schemas()).filter(s => schemaVisible(node.def.schemaFilter, s.name));
                return schemas.map(s => this.node(node, 'schema', s.name, {
                    schema: s.name,
                    label: s.name,
                    icon: new vscode.ThemeIcon('symbol-namespace'),
                    collapsible: true,
                }));
            }
            case 'schema': {
                const tables = await meta.level(node.schema, 'tables');
                const count = kind => tables
                    .filter(t => (kind === 'views' ? t.kind === 'view' : t.kind !== 'view')).length;
                return (session.dialect.schemaFolders || DEFAULT_FOLDERS).map(f => this.node(node, 'folder-' + f, f, {
                    schema: node.schema,
                    folder: f,
                    label: SCHEMA_FOLDERS[f],
                    icon: new vscode.ThemeIcon('folder'),
                    collapsible: true,
                    description: f === 'tables' || f === 'views' ? String(count(f)) : '',
                }));
            }
            case 'folder-tables':
            case 'folder-views': {
                const tables = await meta.level(node.schema, 'tables');
                const views = node.folder === 'views';
                const shown = tables.filter(t => (t.kind === 'view') === views);
                return shown.map(t => this.node(node, t.kind === 'view' ? 'view' : 'table', t.name, {
                    schema: node.schema,
                    name: t.name,
                    label: t.name,
                    icon: new vscode.ThemeIcon(t.kind === 'view' ? 'eye' : 'table'),
                    collapsible: true,
                    extra: t.materialized ? { materialized: true } : undefined,
                    description: t.materialized ? 'materialized' : '',
                    tooltip: [
                        t.comment, t.engine && `Engine: ${t.engine}`,
                        t.rowEstimate != null && `≈ ${t.rowEstimate} rows`,
                    ].filter(Boolean).join('\n'),
                }));
            }
            case 'folder-routines': {
                const routines = await meta.level(node.schema, 'routines');
                // PostgreSQL overloads routines: the argument types are part of the name
                return routines.map(r => {
                    const name = r.args !== undefined ? `${r.name}(${r.args})` : r.name;
                    const returns = r.kind === 'function' && r.returns ? `→ ${r.returns}` : r.kind;
                    return this.node(node, r.kind, name, {
                        schema: node.schema, name, label: r.name,
                        icon: new vscode.ThemeIcon(r.kind === 'function' ? 'symbol-function' : 'symbol-method'),
                        description: r.args !== undefined ? `(${r.args}) ${returns}` : returns,
                        tooltip: r.comment,
                    });
                });
            }
            case 'folder-triggers': {
                const triggers = await meta.level(node.schema, 'triggers');
                return triggers.map(t => this.triggerNode(node, t));
            }
            case 'folder-events': {
                const events = await meta.level(node.schema, 'events');
                return events.map(e => this.node(node, 'event', e.name, {
                    schema: node.schema, name: e.name, label: e.name, icon: new vscode.ThemeIcon('calendar'),
                    description: [e.type, e.status].filter(Boolean).join(', ').toLowerCase(),
                }));
            }
            case 'folder-sequences': {
                const sequences = await meta.level(node.schema, 'sequences');
                return sequences.map(q => this.node(node, 'sequence', q.name, {
                    schema: node.schema, name: q.name, label: q.name, icon: new vscode.ThemeIcon('symbol-number'),
                    description: [q.type, q.owner && `owned by ${q.owner}`].filter(Boolean).join(', '),
                    tooltip: q.comment,
                }));
            }
            case 'table':
            case 'view':
                return TABLE_FOLDERS.filter(f => node.kind === 'table' || f.folder === 'columns').map(f =>
                    this.node(node, 'tfolder-' + f.folder, f.folder, {
                        schema: node.schema, name: node.name, folder: f.folder, label: f.label,
                        icon: new vscode.ThemeIcon('folder'), collapsible: true,
                    }));
            case 'tfolder-columns': {
                const cols = await meta.forTable(node.schema, node.name, 'columns');
                return cols.map(c => this.node(node, 'column', c.name, {
                    schema: node.schema, table: node.name, name: c.name, label: c.name,
                    icon: new vscode.ThemeIcon(c.key === 'primary' ? 'key' : 'symbol-field'),
                    description: [
                        c.type, c.nullable ? '' : 'not null',
                        c.defaultValue != null ? `= ${c.defaultValue}` : '', c.extra,
                    ].filter(Boolean).join(' '),
                    tooltip: [c.comment, c.key && `Key: ${c.key}`].filter(Boolean).join('\n'),
                }));
            }
            case 'tfolder-indexes': {
                const idx = await meta.forTable(node.schema, node.name, 'indexes');
                return idx.map(i => this.node(node, 'index', i.name, {
                    label: i.name, icon: new vscode.ThemeIcon(i.primary ? 'key' : 'list-ordered'),
                    description: `(${i.columns.join(', ')})${i.unique && !i.primary ? ' unique' : ''}`,
                }));
            }
            case 'tfolder-foreignKeys': {
                const fks = await meta.forTable(node.schema, node.name, 'foreignKeys');
                return fks.map(f => this.node(node, 'foreignKey', f.name, {
                    label: f.name, icon: new vscode.ThemeIcon('references'),
                    description: `(${f.columns.join(', ')}) → ${f.refSchema === node.schema ? '' : f.refSchema + '.'}` +
                        `${f.refTable} (${f.refColumns.join(', ')})`,
                }));
            }
            case 'tfolder-triggers': {
                const triggers = await meta.forTable(node.schema, node.name, 'triggers');
                return triggers.map(t => this.triggerNode(node, t));
            }
            default:
                return [];
        }
    }

    triggerNode(parent, t) {
        return this.node(parent, 'trigger', t.name, {
            schema: parent.schema, name: t.name, label: t.name, icon: new vscode.ThemeIcon('zap'),
            extra: { table: t.table },
            description: `${t.timing} ${t.event} on ${t.table}`.toLowerCase(),
        });
    }

    connectionNode(def) {
        const { session } = this.ctx.live(def.id);
        const status = session.status;
        const item = new vscode.TreeItem(def.name, vscode.TreeItemCollapsibleState.Collapsed);
        // An expanded node asks for its children again on every refresh, and that connects. A new id after Disconnect
        // makes VS Code treat the node as new and show it collapsed.
        item.id = session.disconnects ? `${def.id}~${session.disconnects}` : def.id;
        item.contextValue = `connection-${status}`;
        const icon = status === 'connecting' ? 'loading~spin' : status === 'error' ? 'error' : 'database';
        item.iconPath = status === 'error' ? new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'))
            : colorIcon(icon, status === 'connected' || status === 'disconnected' ? def.color : '');
        const flags = [
            def.readOnly && 'read-only', def.production && 'production', def.scope === 'workspace' && 'workspace',
        ].filter(Boolean);
        item.description = [status === 'connected' ? '' : status === 'disconnected' ? '' : status, ...flags]
            .filter(Boolean).join(' · ');
        const tip = new vscode.MarkdownString();
        tip.appendText(`${def.user}@${def.host}:${def.port}`);
        if (session.serverVersion) {
            tip.appendText(`\n${session.serverVersion}`);
        }
        if (session.error) {
            tip.appendText(`\n\n${session.error}`);
        }
        item.tooltip = tip;
        return { kind: 'connection', connId: def.id, def, item };
    }

    node(parent, kind, key, o) {
        const item = new vscode.TreeItem(o.label, o.collapsible ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None);
        item.id = `${parent.item.id}/${kind}:${key}`;
        item.iconPath = o.icon;
        item.description = o.description || undefined;
        item.tooltip = o.tooltip || undefined;
        item.contextValue = kind;
        return {
            kind, parent, connId: parent.connId, item, database: o.database || parent.database,
            schema: o.schema, name: o.name, table: o.table, folder: o.folder, extra: o.extra,
        };
    }

    messageNode(parent, text, icon) {
        const item = new vscode.TreeItem(text, vscode.TreeItemCollapsibleState.None);
        item.id = `${parent.item.id}/message`;
        item.iconPath = new vscode.ThemeIcon(icon);
        item.tooltip = text;
        return { kind: 'message', parent, connId: parent.connId, database: parent.database, item };
    }
}

module.exports = { ExplorerProvider };
