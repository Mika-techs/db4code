'use strict';
// Table designer webview: columns, indexes, foreign keys and options of one table as editable rows. The host turns
// the edited model into ALTER TABLE / CREATE TABLE statements and shows them before anything runs.
/* global acquireVsCodeApi, document, window */

(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');

    const state = {
        orig: null,
        model: null, // edited copy; items carry `dropped` until the preview
        tab: 'columns',
        readOnly: false,
        tables: [],
        fkRules: [],
        indexKinds: [],
        features: null, // from the dialect; MYSQL_FEATURES when it sends none
        preview: null,
        nextId: 1,
    };

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) {
            e.className = cls;
        }
        if (text !== undefined) {
            e.textContent = text;
        }
        return e;
    }

    function button(text, title, onClick, cls) {
        const b = el('button', cls || 'secondary small', text);
        b.title = title;
        b.addEventListener('click', onClick);
        return b;
    }

    const clone = x => JSON.parse(JSON.stringify(x));

    // the layout MySQL / MariaDB had before dialects could describe their designer
    const MYSQL_FEATURES = {
        engine: true,
        tableCollation: true,
        autoIncrement: true,
        identity: null,
        indexMethods: null,
        indexComment: true,
        indexLengths: true,
        typePlaceholder: 'varchar(100)',
        defaultHint: 'SQL: 0, \'text\', NULL, CURRENT_TIMESTAMP',
    };

    // ---------------------------------------------------------------- layout

    const header = el('div', 'header');
    const titleEl = el('div', 'title');
    const tabsEl = el('div', 'tabs');
    header.append(titleEl, tabsEl);
    const banner = el('div', 'banner');
    const reasonEl = el('div', 'banner info-banner');
    const body = el('div', 'body');
    const footer = el('div', 'footer');
    const previewBtn = button('Preview…', 'Show the statements that apply these changes', () => preview(), '');
    const revertBtn = button('Revert', 'Throw away the changes', () => {
        state.model = clone(state.orig);
        showBanner(null);
        render();
    });
    const reloadBtn = button('Reload', 'Load the table definition again from the server', () => {
        vscode.postMessage({ type: 'reload', pending: changeCount() });
    });
    const status = el('div', 'status');
    footer.append(previewBtn, revertBtn, reloadBtn, status);
    const overlay = el('div', 'overlay');
    overlay.style.display = 'none';
    app.append(header, reasonEl, banner, body, footer, overlay);

    const TABS = [['columns', 'Columns'], ['indexes', 'Indexes'], ['foreignKeys', 'Foreign Keys'],
        ['options', 'Options']];

    function showBanner(text, level) {
        banner.style.display = text ? '' : 'none';
        banner.className = 'banner ' + (level || 'error');
        banner.textContent = text || '';
    }

    // ---------------------------------------------------------------- change tracking

    function origOf(list, item) {
        return state.orig[list].find(x => x.id === item.id) || null;
    }

    function differs(a, b, field) {
        return String(a[field] ?? '') !== String(b[field] ?? '');
    }

    function rowState(list, item) {
        if (item.dropped) {
            return 'dropped';
        }
        const o = origOf(list, item);
        if (!o) {
            return 'new';
        }
        return Object.keys(item).some(k => k !== 'dropped' && differs(o, item, k)) ? 'changed' : '';
    }

    function changeCount() {
        if (!state.model) {
            return 0;
        }
        let n = 0;
        for (const list of ['columns', 'indexes', 'foreignKeys']) {
            n += state.model[list].filter(x => rowState(list, x)).length;
            n += state.orig[list].filter(o => !state.model[list].some(x => x.id === o.id)).length;
        }
        for (const k of ['name', 'engine', 'collation', 'comment']) {
            if (differs(state.orig, state.model, k)) {
                n++;
            }
        }
        return n;
    }

    function updateStatus() {
        const n = changeCount();
        status.textContent = state.model && state.model.isNew ? 'New table' : n ? `${n} change${n === 1 ? '' : 's'}`
            : 'No changes';
        previewBtn.disabled = state.readOnly || (!n && !(state.model && state.model.isNew));
        revertBtn.disabled = !n;
    }

    // ---------------------------------------------------------------- editors

    function input(item, field, o = {}) {
        const e = el('input', 'cell-input' + (o.cls ? ' ' + o.cls : ''));
        e.type = 'text';
        e.value = item[field] ?? '';
        e.spellcheck = false;
        if (o.placeholder) {
            e.placeholder = o.placeholder;
        }
        if (o.list) {
            e.setAttribute('list', o.list);
        }
        e.disabled = state.readOnly || item.dropped || Boolean(o.disabled);
        e.addEventListener('input', () => {
            item[field] = o.nullIfEmpty && e.value.trim() === '' ? null : e.value;
            refreshRow(e);
        });
        return e;
    }

    function checkbox(item, field, o = {}) {
        const e = el('input', 'cell-check');
        e.type = 'checkbox';
        e.checked = o.invert ? !item[field] : Boolean(item[field]);
        e.disabled = state.readOnly || item.dropped || Boolean(o.disabled);
        e.addEventListener('change', () => {
            item[field] = o.invert ? !e.checked : e.checked;
            refreshRow(e);
        });
        return e;
    }

    function select(item, field, options, o = {}) {
        const e = el('select', 'cell-select');
        for (const v of options) {
            const opt = el('option', '', o.labels ? o.labels[v] || v : v);
            opt.value = v;
            e.append(opt);
        }
        e.value = item[field] ?? '';
        e.disabled = state.readOnly || item.dropped || Boolean(o.disabled);
        e.addEventListener('change', () => {
            item[field] = o.nullIfEmpty && e.value === '' ? null : e.value;
            refreshRow(e);
        });
        return e;
    }

    /** Re-marks the row an input belongs to after an edit. */
    function refreshRow(e) {
        const tr = e.closest('tr');
        if (tr && tr.dataset.list) {
            const item = state.model[tr.dataset.list].find(x => x.id === tr.dataset.id);
            tr.className = rowState(tr.dataset.list, item);
        }
        updateStatus();
    }

    function rowActions(list, item, index) {
        const td = el('td', 'actions');
        if (state.readOnly) {
            return td;
        }
        const items = state.model[list];
        if (list === 'columns' && !origOf(list, item)) {
            // only new columns can be placed; existing ones keep their position
            const up = button('↑', 'Move up', () => {
                if (index > 0) {
                    [items[index - 1], items[index]] = [items[index], items[index - 1]];
                    render();
                }
            }, 'icon');
            const down = button('↓', 'Move down', () => {
                if (index < items.length - 1) {
                    [items[index + 1], items[index]] = [items[index], items[index + 1]];
                    render();
                }
            }, 'icon');
            td.append(up, down);
        }
        if (item.dropped) {
            td.append(button('Restore', 'Keep this item', () => {
                item.dropped = false;
                render();
            }, 'secondary small'));
        } else {
            td.append(button('×', origOf(list, item) ? 'Drop' : 'Remove', () => {
                if (origOf(list, item)) {
                    item.dropped = true;
                } else {
                    items.splice(index, 1);
                }
                render();
            }, 'icon'));
        }
        return td;
    }

    function table(headers, rows) {
        const t = el('table', 'design-table');
        const head = el('tr');
        for (const h of headers) {
            const th = el('th', '', h[0]);
            if (h[1]) {
                th.title = h[1];
            }
            head.append(th);
        }
        t.append(el('thead'));
        t.firstChild.append(head);
        const tbody = el('tbody');
        tbody.append(...rows);
        t.append(tbody);
        return t;
    }

    function row(list, item, cells, index) {
        const tr = el('tr', rowState(list, item));
        tr.dataset.list = list;
        tr.dataset.id = item.id;
        for (const c of cells) {
            const td = el('td');
            td.append(c);
            tr.append(td);
        }
        tr.append(rowActions(list, item, index));
        return tr;
    }

    function renderColumns() {
        const f = state.features;
        const rows = state.model.columns.map((c, i) => {
            const gen = Boolean(c.generated);
            const cells = [
                input(c, 'name'),
                input(c, 'type', { disabled: gen, placeholder: f.typePlaceholder }),
                checkbox(c, 'nullable', { invert: true, disabled: gen }),
                input(c, 'defaultSql', { disabled: gen, nullIfEmpty: true, placeholder: gen ? 'generated' : 'none',
                    cls: 'sql' }),
            ];
            if (f.identity) {
                cells.push(select(c, 'identity', ['', ...f.identity], { labels: { '': 'none' }, nullIfEmpty: true,
                    disabled: gen }));
            }
            if (f.autoIncrement) {
                cells.push(checkbox(c, 'autoIncrement', { disabled: gen }));
            }
            cells.push(input(c, 'comment', { disabled: gen }));
            const tr = row('columns', c, cells, i);
            if (gen) {
                tr.title = `Generated: ${c.generated}. Only the name can change here.`;
            }
            return tr;
        });
        const add = button('Add Column', f.autoIncrement ? 'Add a column (placed where you move it)'
            : 'Add a column (added after the existing ones)', () => {
            const c = { id: 'new:' + state.nextId++, name: '', type: 'varchar(100)', nullable: true,
                defaultSql: null, autoIncrement: false, onUpdate: null, invisible: false, comment: '',
                collation: null, generated: null };
            if (f.identity) {
                c.identity = null;
            }
            state.model.columns.push(c);
            render();
            const inputs = body.querySelectorAll('tbody tr:last-child input');
            if (inputs[0]) {
                inputs[0].focus();
            }
        });
        add.disabled = state.readOnly;
        const headers = [['Name'], ['Type'], ['Not null'], ['Default', f.defaultHint]];
        if (f.identity) {
            headers.push(['Identity', 'GENERATED … AS IDENTITY: needs NOT NULL and no default']);
        }
        if (f.autoIncrement) {
            headers.push(['Auto inc.']);
        }
        headers.push(['Comment'], ['']);
        return [table(headers, rows), add];
    }

    function renderIndexes() {
        const kinds = state.indexKinds;
        const labels = { primary: 'PRIMARY KEY', unique: 'UNIQUE', index: 'INDEX', fulltext: 'FULLTEXT',
            spatial: 'SPATIAL' };
        const f = state.features;
        const rows = state.model.indexes.map((ix, i) => {
            const fixed = ix.editable === false;
            const cells = [
                input(ix, 'name', { disabled: ix.kind === 'primary' || fixed }),
                select(ix, 'kind', kinds, { labels, disabled: fixed }),
            ];
            if (f.indexMethods) {
                cells.push(select(ix, 'method', f.indexMethods, { disabled: fixed || ix.kind === 'primary' }));
            }
            cells.push(input(ix, 'parts', { disabled: fixed, placeholder: f.indexLengths ? 'a, b(10), c DESC'
                : 'a, b DESC', cls: 'sql' }));
            if (f.indexComment) {
                cells.push(input(ix, 'comment', { disabled: fixed }));
            }
            const tr = row('indexes', ix, cells, i);
            if (fixed) {
                tr.title = 'This index has an expression part; it can only be dropped here.';
            }
            return tr;
        });
        const add = button('Add Index', 'Add an index', () => {
            const ix = { id: 'new:' + state.nextId++, name: `ix_${state.model.name || 't'}_` + state.nextId,
                kind: 'index', parts: '', comment: '', editable: true };
            if (f.indexMethods) {
                ix.method = f.indexMethods[0];
            }
            state.model.indexes.push(ix);
            render();
        });
        add.disabled = state.readOnly;
        const headers = [['Name'], ['Kind']];
        if (f.indexMethods) {
            headers.push(['Method']);
        }
        headers.push(['Columns', f.indexLengths ? 'Comma-separated: name, name(length), name DESC'
            : 'Comma-separated: name, name DESC']);
        if (f.indexComment) {
            headers.push(['Comment']);
        }
        headers.push(['']);
        return [table(headers, rows), add];
    }

    function renderForeignKeys() {
        const rows = state.model.foreignKeys.map((fk, i) => row('foreignKeys', fk, [
            input(fk, 'name'),
            input(fk, 'columns', { placeholder: 'a, b', cls: 'sql' }),
            input(fk, 'refTable', { list: 'tables', placeholder: 'table or schema.table' }),
            input(fk, 'refColumns', { placeholder: 'id', cls: 'sql' }),
            select(fk, 'onUpdate', state.fkRules),
            select(fk, 'onDelete', state.fkRules),
        ], i));
        const add = button('Add Foreign Key', 'Add a foreign key', () => {
            state.model.foreignKeys.push({ id: 'new:' + state.nextId++, name: `fk_${state.model.name || 't'}_` +
                state.nextId, columns: '', refTable: '', refColumns: '', onUpdate: state.fkRules[0],
                onDelete: state.fkRules[0] });
            render();
        });
        add.disabled = state.readOnly;
        const list = el('datalist');
        list.id = 'tables';
        for (const t of state.tables) {
            const o = el('option');
            o.value = t;
            list.append(o);
        }
        return [table([['Name'], ['Columns'], ['References'], ['Referenced columns'], ['On update'], ['On delete'],
            ['']], rows), add, list];
    }

    function renderOptions() {
        const m = state.model;
        const form = el('div', 'options');
        const field = (label, e, hint) => {
            const l = el('label', 'opt-label', label);
            const wrap = el('div', 'opt-field');
            wrap.append(e);
            if (hint) {
                wrap.append(el('div', 'hint', hint));
            }
            form.append(l, wrap);
            e.addEventListener('input', () => {
                e.classList.toggle('changed', differs(state.orig, m, e.dataset.field));
                updateStatus();
            });
            return e;
        };
        const opt = (fieldName, o) => {
            const e = input(m, fieldName, o);
            e.dataset.field = fieldName;
            e.classList.toggle('changed', differs(state.orig, m, fieldName));
            return e;
        };
        field('Name', opt('name', { placeholder: 'table name' }), m.isNew ? '' : 'Renaming runs RENAME TO.');
        if (state.features.engine) {
            const engines = el('datalist');
            engines.id = 'engines';
            for (const e of ['InnoDB', 'MyISAM', 'MEMORY', 'ARCHIVE', 'Aria', 'CSV']) {
                const o = el('option');
                o.value = e;
                engines.append(o);
            }
            form.append(engines);
            field('Engine', opt('engine', { list: 'engines', placeholder: 'server default' }));
        }
        if (state.features.tableCollation) {
            field('Collation', opt('collation', { placeholder: 'server default' }),
                'Default for new columns; existing columns keep theirs.');
        }
        field('Comment', opt('comment', {}));
        return [form];
    }

    function render() {
        if (!state.model) {
            return;
        }
        titleEl.textContent = state.model.isNew ? `New table in ${state.model.schema}`
            : `${state.model.schema}.${state.orig.name}`;
        tabsEl.replaceChildren(...TABS.map(([id, label]) => {
            const t = el('div', 'tab' + (state.tab === id ? ' active' : ''), label);
            const n = id === 'options' ? 0 : state.model[id].length;
            if (id !== 'options') {
                t.append(el('span', 'count', String(n)));
            }
            t.addEventListener('click', () => {
                state.tab = id;
                render();
            });
            return t;
        }));
        const parts = { columns: renderColumns, indexes: renderIndexes, foreignKeys: renderForeignKeys,
            options: renderOptions }[state.tab]();
        body.replaceChildren(...parts);
        updateStatus();
    }

    // ---------------------------------------------------------------- preview

    function preview() {
        const m = clone(state.model);
        for (const list of ['columns', 'indexes', 'foreignKeys']) {
            m[list] = m[list].filter(x => !x.dropped).map(x => {
                delete x.dropped;
                return x;
            });
        }
        vscode.postMessage({ type: 'preview', model: m });
    }

    function showPreview(msg) {
        state.preview = msg;
        const dialog = el('div', 'dialog');
        const n = msg.count;
        dialog.append(el('div', 'dialog-title', `Run ${n} statement${n === 1 ? '' : 's'}?`));
        if (msg.production) {
            dialog.append(el('div', 'dialog-warn', `"${msg.connection}" is a production connection.`));
        }
        dialog.append(el('pre', 'preview-sql', msg.text), el('div', 'dialog-note', msg.transactional
            ? 'The statements run in one transaction. If one fails, nothing is applied.'
            : 'DDL commits each statement. If one fails, the ones before it stay applied.'));
        const buttons = el('div', 'dialog-buttons');
        const ok = el('button', '', 'Execute');
        ok.title = 'Ctrl+Enter';
        ok.addEventListener('click', () => confirm());
        const copy = el('button', 'secondary', 'Copy SQL');
        copy.addEventListener('click', () => vscode.postMessage({ type: 'copySql' }));
        const consoleBtn = el('button', 'secondary', 'Open in Console');
        consoleBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'openConsole' });
            closePreview(true);
        });
        const cancel = el('button', 'secondary', 'Cancel');
        cancel.title = 'Escape';
        cancel.addEventListener('click', () => closePreview(true));
        buttons.append(ok, copy, consoleBtn, cancel);
        dialog.append(buttons);
        dialog.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                e.preventDefault();
                closePreview(true);
            } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                confirm();
            }
        });
        overlay.replaceChildren(dialog);
        overlay.style.display = '';
        (msg.production ? cancel : ok).focus();
    }

    function confirm() {
        const p = state.preview;
        closePreview(false);
        if (p) {
            status.textContent = 'Running…';
            vscode.postMessage({ type: 'execute', id: p.id });
        }
    }

    function closePreview(cancelled) {
        if (cancelled && state.preview) {
            vscode.postMessage({ type: 'cancelPreview' });
        }
        state.preview = null;
        overlay.style.display = 'none';
        overlay.replaceChildren();
    }

    // ---------------------------------------------------------------- clipboard (Copy SQL)

    let pendingCopy = null;
    document.addEventListener('copy', e => {
        if (pendingCopy === null) {
            return; // normal text copy
        }
        e.clipboardData.setData('text/plain', pendingCopy);
        e.preventDefault();
        pendingCopy = null;
        vscode.postMessage({ type: 'copied' });
    });

    // ---------------------------------------------------------------- messages

    window.addEventListener('message', e => {
        const msg = e.data;
        switch (msg.type) {
            case 'init':
                state.orig = msg.model;
                state.model = clone(msg.model);
                state.readOnly = msg.readOnly;
                state.tables = msg.tables;
                state.fkRules = msg.fkRules;
                state.indexKinds = msg.indexKinds;
                state.features = { ...MYSQL_FEATURES, ...(msg.features || {}) };
                reasonEl.textContent = msg.reason;
                reasonEl.style.display = msg.reason ? '' : 'none';
                showBanner(null);
                if (msg.model.isNew) {
                    state.tab = 'options';
                }
                render();
                break;
            case 'invalid':
                showBanner(msg.errors.join('\n'), 'error');
                break;
            case 'error':
                showBanner(msg.text, 'error');
                updateStatus();
                break;
            case 'preview':
                showBanner(null);
                showPreview(msg);
                break;
            case 'applied':
                showBanner('Applied.', 'info');
                break;
            case 'copyText':
                pendingCopy = msg.text;
                vscode.postMessage({ type: 'copyReady', requestId: msg.requestId });
                break;
        }
    });
    showBanner(null);
    reasonEl.style.display = 'none';
    vscode.postMessage({ type: 'ready' });
})();
