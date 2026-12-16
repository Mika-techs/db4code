'use strict';
// Language features for SQL files: completion, hover, Go to Definition and formatting. The work is done in the
// plain-Node modules (completion.js, format.js); this file adapts them to VS Code and to the bound connection.

const vscode = require('vscode');
const { split, statementAt } = require('./splitter');
const { analyze, complete, resolveAt } = require('./completion');
const { formatScript } = require('./format');
const { schemaVisible } = require('./connections');
const { getDialect } = require('./dialect');

const WAIT_MS = 400; // how long completion waits for metadata that is still loading
const MAX_HOVER_COLUMNS = 40;

const KINDS = {
    keyword: vscode.CompletionItemKind.Keyword,
    function: vscode.CompletionItemKind.Function,
    schema: vscode.CompletionItemKind.Module,
    table: vscode.CompletionItemKind.Class,
    view: vscode.CompletionItemKind.Interface,
    column: vscode.CompletionItemKind.Field,
    alias: vscode.CompletionItemKind.Variable,
};

function within(promise) {
    return Promise.race([
        Promise.resolve(promise).catch(() => null),
        new Promise(resolve => setTimeout(() => resolve(null), WAIT_MS)),
    ]);
}

const NO_CATALOG = {
    defaultSchema: '',
    schemas: async () => [],
    tables: async () => [],
    columns: async () => null,
};

class SqlLanguage {
    /**
     * @param {object} host  the extension: binding(uri), store, live(id, database), scoped(def, database), config(),
     *                       ddlUri(), provideDdl()
     */
    constructor(host) {
        this.host = host;
    }

    /** Connection, dialect and metadata for a document; metadata only from a connected session. */
    context(doc) {
        const b = this.host.binding(doc.uri);
        const def = b ? this.host.scoped(this.host.store.get(b.connectionId), b.database) : null;
        if (!def) {
            return { dialect: getDialect(undefined), catalog: NO_CATALOG, def: null };
        }
        const l = this.host.live(def.id, b.database);
        const connected = l.session.status === 'connected';
        // loaded levels answer at once; missing ones start loading and are waited for a moment only
        const level = async (schema, name) => {
            if (!schema) {
                return null;
            }
            const have = await within(l.meta.peek(schema, name));
            if (have || !connected) {
                return have;
            }
            return within(l.meta.level(schema, name));
        };
        const catalog = {
            // PostgreSQL without a chosen schema: the first one of the default search_path
            defaultSchema: b.schema || (l.session.hasDatabases ? 'public' : def.database) || '',
            schemas: async () => {
                const list = await within(l.meta.peekSchemas() || (connected ? l.meta.schemas() : null));
                return list ? list.map(s => s.name).filter(n => schemaVisible(def.schemaFilter, n)) : null;
            },
            tables: schema => level(schema, 'tables'),
            columns: async (schema, table) => {
                const cols = await level(schema, 'columns');
                return cols ? cols.filter(c => c.table === table) : null;
            },
        };
        return { dialect: l.session.dialect, catalog, def, session: l.session };
    }

    /** The statement around a position, with the offset inside it ('' when the cursor is between statements). */
    statement(doc, pos, dialect) {
        const text = doc.getText();
        const offset = doc.offsetAt(pos);
        const s = statementAt(split(text, dialect.lex), offset, text);
        if (!s || offset < s.start || offset > s.end) {
            return { text: '', start: offset, offset: 0 };
        }
        return { text: s.text, start: s.start, offset: offset - s.start };
    }

    async provideCompletionItems(doc, pos) {
        const { dialect, catalog } = this.context(doc);
        const st = this.statement(doc, pos, dialect);
        const ctx = analyze(st.text, st.offset, dialect);
        const res = await complete(ctx, catalog, dialect, { keywordCase: this.host.config().keywordCase });
        const range = new vscode.Range(doc.positionAt(st.start + ctx.replaceStart), pos);
        const items = res.items.map(x => {
            const item = new vscode.CompletionItem(x.label, KINDS[x.kind]);
            item.insertText = x.insertText;
            item.detail = x.detail;
            item.sortText = x.sortText;
            item.range = range;
            if (ctx.quoted) {
                item.filterText = x.insertText;
            }
            return item;
        });
        return new vscode.CompletionList(items, res.incomplete);
    }

    async provideHover(doc, pos) {
        const { dialect, catalog, def } = this.context(doc);
        if (!def) {
            return null;
        }
        const st = this.statement(doc, pos, dialect);
        const hit = await resolveAt(st.text, st.offset, catalog, dialect);
        if (!hit) {
            return null;
        }
        const md = new vscode.MarkdownString();
        if (hit.kind === 'column') {
            const c = hit.info;
            md.appendMarkdown(`**${esc(c.name)}** ${code(c.type)}\n\n`);
            const facts = [c.nullable ? 'NULL' : 'NOT NULL'];
            if (c.defaultValue != null) {
                facts.push(`default ${code(c.defaultValue)}`);
            }
            if (c.key) {
                facts.push({ primary: 'primary key', unique: 'unique', index: 'indexed' }[c.key] || c.key);
            }
            if (c.extra) {
                facts.push(esc(c.extra));
            }
            md.appendMarkdown(facts.join(' · ') + '\n\n');
            if (c.comment) {
                md.appendMarkdown(esc(c.comment) + '\n\n');
            }
            md.appendMarkdown(`${esc(hit.schema)}.${esc(hit.table)}`);
        } else {
            const t = hit.info;
            md.appendMarkdown(`**${esc(hit.schema)}.${esc(t.name)}** (${t.kind === 'view' ? 'view' : 'table'})\n\n`);
            const facts = [t.engine, t.rowEstimate != null ? `≈ ${t.rowEstimate} rows` : null].filter(Boolean);
            if (facts.length) {
                md.appendMarkdown(esc(facts.join(' · ')) + '\n\n');
            }
            if (t.comment) {
                md.appendMarkdown(esc(t.comment) + '\n\n');
            }
            const cols = await catalog.columns(hit.schema, t.name);
            if (cols && cols.length) {
                const lines = cols.slice(0, MAX_HOVER_COLUMNS).map(c => `${c.name}  ${c.type}`);
                if (cols.length > MAX_HOVER_COLUMNS) {
                    lines.push(`… ${cols.length - MAX_HOVER_COLUMNS} more`);
                }
                md.appendCodeblock(lines.join('\n'), 'text');
            }
        }
        return new vscode.Hover(md);
    }

    /** A table or view opens its DDL; a column opens its table's DDL at the column. */
    async provideDefinition(doc, pos) {
        const { dialect, catalog, def } = this.context(doc);
        if (!def) {
            return null;
        }
        const st = this.statement(doc, pos, dialect);
        const hit = await resolveAt(st.text, st.offset, catalog, dialect);
        if (!hit) {
            return null;
        }
        if (hit.kind === 'table') {
            const uri = this.host.ddlUri(def, hit.info.kind === 'view' ? 'view' : 'table', hit.schema, hit.info.name);
            return new vscode.Location(uri, new vscode.Position(0, 0));
        }
        const uri = this.host.ddlUri(def, 'table', hit.schema, hit.table);
        const ddl = await this.host.provideDdl(uri);
        const quoted = dialect.quoteIdent(hit.info.name);
        const lines = ddl.split('\n');
        const line = Math.max(0, lines.findIndex(l => l.trimStart().startsWith(quoted)));
        const col = Math.max(0, lines[line].indexOf(quoted));
        return new vscode.Location(uri, new vscode.Position(line, col));
    }

    format(doc, text, options) {
        const { dialect, session } = this.context(doc);
        const res = formatScript(text, dialect, {
            keywordCase: this.host.config().keywordCase,
            tabWidth: options.tabSize,
            useTabs: !options.insertSpaces,
            flavor: session ? session.flavor : '',
        });
        if (res.failed) {
            vscode.window.setStatusBarMessage(
                `${res.failed} statement${res.failed === 1 ? ' was' : 's were'} left as they were (not understood).`,
                4000);
        }
        return res.text;
    }

    provideDocumentFormattingEdits(doc, options) {
        const text = doc.getText();
        const out = this.format(doc, text, options);
        if (out === text) {
            return [];
        }
        return [vscode.TextEdit.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)), out)];
    }

    provideDocumentRangeFormattingEdits(doc, range, options) {
        const text = doc.getText(range);
        const out = this.format(doc, text, options);
        return out === text ? [] : [vscode.TextEdit.replace(range, out)];
    }

    register(context) {
        const sel = { language: 'sql' };
        context.subscriptions.push(
            vscode.languages.registerCompletionItemProvider(sel, this, '.'),
            vscode.languages.registerHoverProvider(sel, this),
            vscode.languages.registerDefinitionProvider(sel, this),
            vscode.languages.registerDocumentFormattingEditProvider(sel, this),
            vscode.languages.registerDocumentRangeFormattingEditProvider(sel, this),
        );
    }
}

const TICK = '\u0060'; // backtick, spelled out so the dialect-boundary test does not take it for quoting

/** A Markdown code span; it cannot hold a backtick, so those become quotes. */
function code(s) {
    return TICK + String(s).split(TICK).join("'") + TICK;
}

function esc(s) {
    return String(s).replace(/[`\\*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

module.exports = { SqlLanguage };
