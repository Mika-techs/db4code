'use strict';
// Table editor webview: the rows of one table with pending changes. Edits, new rows and deletions stay here until
// Submit; the host turns them into statements, shows them, and runs them in one transaction.
/* global acquireVsCodeApi, document, window, DbGrid */

(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const DEF = Object.freeze({ def: true }); // pending DEFAULT

    const state = {
        title: '',
        connection: '',
        columns: [], // table columns (name, type, nullable, editKind, key, …) plus numeric / binary from the driver
        editable: false,
        reason: '',
        keyCols: [],
        rows: [], // { id, orig: array|null (null: new row), cur: array, deleted: boolean, changed: Set<col> }
        loaded: 0,
        truncated: false,
        done: false,
        orderBy: [],
        where: '',
        busy: false,
        invalid: new Map(), // row id -> Set of column indexes with a problem
        nextId: 1,
        preview: null,
        settings: { nullDisplay: '<null>' },
    };
    const view = []; // the grid's rows: state.rows[i].cur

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
        const b = el('button', 'secondary small' + (cls ? ' ' + cls : ''), text);
        b.title = title;
        b.addEventListener('click', onClick);
        return b;
    }

    // ---------------------------------------------------------------- layout

    const bar = el('div', 'bar');
    const titleEl = el('div', 'title');
    const addBtn = button('Add Row', 'Add a row (Alt+Insert)', () => addRow());
    const cloneBtn = button('Clone Row', 'Copy the current row into a new row (Ctrl+D)', () => cloneRow());
    const deleteBtn = button('Delete Rows', 'Mark the selected rows for deletion (Delete)', () => deleteRows());
    const submitBtn = button('Submit', 'Preview and run the pending changes (Ctrl+Enter)', () => submit(), 'primary');
    const revertBtn = button('Revert', 'Throw away all pending changes', () => revertAll());
    const reloadBtn = button('Reload', 'Load the rows again from the server', () => reload());
    const info = el('div', 'info');
    const more = button('Fetch more', 'Load the next rows', () => {
        vscode.postMessage({ type: 'fetchMore', offset: state.loaded });
    });
    const sep = () => el('span', 'sep');
    bar.append(titleEl, addBtn, cloneBtn, deleteBtn, sep(), submitBtn, revertBtn, sep(), reloadBtn, info, more);

    const banner = el('div', 'banner');
    const bannerText = el('div', 'banner-text');
    const bannerClose = el('span', 'tab-btn banner-close', '×');
    bannerClose.title = 'Dismiss';
    bannerClose.addEventListener('click', () => showBanner(null));
    banner.append(bannerText, bannerClose);
    const reasonEl = el('div', 'banner info-banner');

    const filter = el('div', 'filter');
    const whereLabel = el('label', 'where-label', 'WHERE');
    const where = el('input', 'where');
    where.id = 'where';
    whereLabel.htmlFor = 'where';
    where.placeholder = 'condition, Enter to apply';
    where.spellcheck = false;
    filter.append(whereLabel, where);
    where.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            e.preventDefault();
            refetch(state.orderBy, where.value.trim());
        } else if (e.key === 'Escape') {
            where.value = state.where;
            grid.focus();
        }
    });

    const gridHost = el('div', 'grid-host');
    const overlay = el('div', 'overlay');
    overlay.style.display = 'none';
    app.append(bar, reasonEl, banner, filter, gridHost, overlay);

    const grid = new DbGrid(gridHost, {
        nullText: state.settings.nullDisplay,
        onOpen: (r, c) => editCell(r, c),
        onKey: e => onKey(e),
        onSort: (col, additive) => {
            if (!state.busy) {
                refetch(nextSort(state.orderBy, col, additive), state.where);
            }
        },
        rowClass: r => {
            const row = state.rows[r];
            return !row ? '' : row.deleted ? 'row-deleted' : !row.orig ? 'row-new' : '';
        },
        cellClass: (r, c) => {
            const row = state.rows[r];
            if (!row) {
                return '';
            }
            const bad = state.invalid.get(row.id);
            return (row.changed.has(c) ? 'changed' : '') + (bad && bad.has(c) ? ' invalid' : '');
        },
    });

    function setGridContext() {
        gridHost.dataset.vscodeContext = JSON.stringify({
            webviewSection: 'grid', editable: state.editable, preventDefaultContextMenuItems: true,
        });
    }

    // ---------------------------------------------------------------- rows and changes

    function sameCell(a, b) {
        if (a === b) {
            return true;
        }
        if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
            return false;
        }
        return Boolean(a.def) === Boolean(b.def) && a.ref === b.ref && a.hex === b.hex && a.size === b.size;
    }

    function syncView() {
        view.length = 0;
        for (const row of state.rows) {
            view.push(row.cur);
        }
    }

    function rowById(id) {
        return state.rows.find(r => r.id === id) || null;
    }

    function colIndex(name) {
        return state.columns.findIndex(c => c.name === name);
    }

    function canEdit(col) {
        return state.editable && col.editKind !== 'none';
    }

    /** Pending changes in the form the host plans statements from. */
    function changes() {
        const out = [];
        state.rows.forEach((row, i) => {
            const base = { rowId: row.id, row: i + 1 };
            if (!row.orig) {
                if (!row.deleted) {
                    const values = {};
                    state.columns.forEach((col, c) => {
                        if (col.editKind !== 'none') {
                            values[col.name] = row.cur[c];
                        }
                    });
                    out.push({ ...base, kind: 'insert', values });
                }
                return;
            }
            const key = {};
            for (const name of state.keyCols) {
                key[name] = row.orig[colIndex(name)];
            }
            if (row.deleted) {
                out.push({ ...base, kind: 'delete', key });
            } else if (row.changed.size) {
                const values = {};
                for (const c of row.changed) {
                    values[state.columns[c].name] = row.cur[c];
                }
                out.push({ ...base, kind: 'update', key, values });
            }
        });
        return out;
    }

    /** After any change: redraw, update the counts and mirror the changes to the host (for closing the tab). */
    function changed(structure) {
        if (structure) {
            syncView();
            grid.rowsChanged();
        } else {
            grid.invalidate();
        }
        const list = changes();
        vscode.postMessage({ type: 'pending', changes: list });
        renderBar(list);
    }

    function setCell(row, c, value) {
        if (row.deleted) {
            return;
        }
        row.cur[c] = value;
        if (row.orig) {
            if (sameCell(value, row.orig[c])) {
                row.changed.delete(c);
            } else {
                row.changed.add(c);
            }
        }
        const bad = state.invalid.get(row.id);
        if (bad) {
            bad.delete(c);
        }
    }

    function selectedRows() {
        const sel = grid.selection();
        if (sel) {
            return sel.rows.map(r => state.rows[r]).filter(Boolean);
        }
        return grid.cursor && state.rows[grid.cursor.r] ? [state.rows[grid.cursor.r]] : [];
    }

    function notice(text) {
        showBanner(text, 'info');
    }

    function needEditable() {
        if (!state.editable) {
            notice(state.reason || 'This table cannot be edited.');
            return false;
        }
        return true;
    }

    function firstEditableCol() {
        const c = state.columns.findIndex(col => col.editKind !== 'none' && !col.autoIncrement);
        return c >= 0 ? c : 0;
    }

    function addRow() {
        if (!needEditable()) {
            return;
        }
        const row = { id: state.nextId++, orig: null, cur: state.columns.map(() => DEF), deleted: false,
            changed: new Set() };
        state.rows.push(row);
        changed(true);
        grid.select(state.rows.length - 1, firstEditableCol());
        grid.focus();
    }

    function cloneRow() {
        if (!needEditable()) {
            return;
        }
        const sources = selectedRows();
        if (!sources.length) {
            return;
        }
        for (const src of sources) {
            const cur = src.cur.map((v, c) => {
                const col = state.columns[c];
                return col.autoIncrement || col.editKind === 'none' ? DEF : v;
            });
            state.rows.push({ id: state.nextId++, orig: null, cur, deleted: false, changed: new Set() });
        }
        changed(true);
        grid.select(state.rows.length - 1, firstEditableCol());
        grid.focus();
    }

    function deleteRows() {
        if (!needEditable()) {
            return;
        }
        const rows = selectedRows();
        if (!rows.length) {
            return;
        }
        // a second Delete on rows that are all marked already takes the mark away
        const undo = rows.every(r => r.deleted || !r.orig) && rows.some(r => r.deleted);
        for (const row of rows) {
            if (!row.orig) {
                state.rows.splice(state.rows.indexOf(row), 1);
            } else {
                row.deleted = !undo;
            }
        }
        changed(true);
    }

    function setSelected(value) {
        if (!needEditable()) {
            return;
        }
        const sel = grid.selection();
        if (!sel) {
            return;
        }
        for (const r of sel.rows) {
            const row = state.rows[r];
            for (const c of sel.cols) {
                if (row && canEdit(state.columns[c])) {
                    setCell(row, c, value);
                }
            }
        }
        changed(false);
    }

    function revertSelected() {
        const sel = grid.selection();
        if (!sel) {
            return;
        }
        const rows = sel.rows.map(r => state.rows[r]).filter(Boolean);
        for (const row of rows) {
            if (!row.orig) {
                state.rows.splice(state.rows.indexOf(row), 1);
                continue;
            }
            row.deleted = false;
            for (const c of sel.cols) {
                row.cur[c] = row.orig[c];
                row.changed.delete(c);
            }
            if (!row.changed.size) {
                state.invalid.delete(row.id);
            }
        }
        changed(true);
    }

    function revertAll() {
        state.rows = state.rows.filter(r => r.orig);
        for (const row of state.rows) {
            row.cur = row.orig.slice();
            row.deleted = false;
            row.changed.clear();
        }
        state.invalid.clear();
        showBanner(null);
        changed(true);
    }

    function bitsText(cell) {
        const hex = cell && cell.hex ? cell.hex : '0';
        return "b'" + BigInt('0x' + hex).toString(2) + "'";
    }

    /** Opens the cell editor; `initial` replaces the value (typing into a cell). */
    function editCell(r, c, initial) {
        const row = state.rows[r];
        const col = state.columns[c];
        if (!row || !col) {
            return;
        }
        if (!state.editable || row.deleted) {
            openValue(r, c);
            return;
        }
        if (col.editKind === 'none') {
            notice(`${col.name} is a generated column and cannot be edited.`);
            return;
        }
        if (col.editKind === 'bytes') {
            openValue(r, c); // offers Load from File…
            return;
        }
        const v = row.cur[c];
        let text = '';
        if (initial !== undefined) {
            text = initial;
        } else if (typeof v === 'string') {
            text = v;
        } else if (v && typeof v === 'object' && v.bin && col.editKind === 'bits') {
            text = bitsText(v);
        }
        grid.startEdit(r, c, text, (value, how) => {
            const unchanged = initial === undefined && typeof v === 'string' && value === v;
            if (!unchanged) {
                setCell(row, c, value);
                changed(false);
            }
            const rr = state.rows.indexOf(row);
            if (how === 'tab' || how === 'shift-tab') {
                grid.select(rr, c + (how === 'tab' ? 1 : -1));
            } else if (how === 'submit') {
                submit();
            }
        });
    }

    function openValue(r, c) {
        const row = state.rows[r];
        if (!row) {
            return;
        }
        const v = row.cur[c];
        vscode.postMessage({
            type: 'openValue', rowId: row.id, col: c, row: r, column: state.columns[c],
            cell: v && typeof v === 'object' && v.def ? null : v,
        });
    }

    function loadFile() {
        if (!needEditable() || !grid.cursor) {
            return;
        }
        const row = state.rows[grid.cursor.r];
        if (row && !row.deleted) {
            vscode.postMessage({ type: 'loadFile', rowId: row.id, col: grid.cursor.c });
        }
    }

    // ---------------------------------------------------------------- submit, reload

    function submit() {
        if (state.busy || state.preview) {
            return;
        }
        grid.finishEdit(true, 'blur');
        const list = changes();
        if (!list.length) {
            notice('Nothing to submit.');
            return;
        }
        vscode.postMessage({ type: 'submit', changes: list });
    }

    function pendingCount() {
        return changes().length;
    }

    function refetch(orderBy, whereText) {
        if (state.busy) {
            return;
        }
        grid.finishEdit(true, 'blur');
        vscode.postMessage({ type: 'refetch', orderBy, where: whereText, pending: pendingCount() });
    }

    function reload() {
        if (state.busy) {
            return;
        }
        grid.finishEdit(true, 'blur');
        vscode.postMessage({ type: 'reload', pending: pendingCount() });
    }

    /** Clicking an arrow cycles ascending → descending → off; with Ctrl the column is added to the sort. */
    function nextSort(orderBy, col, additive) {
        const cur = orderBy.find(s => s.index === col);
        const next = !cur ? { index: col, desc: false } : !cur.desc ? { index: col, desc: true } : null;
        if (!additive) {
            return next ? [next] : [];
        }
        const rest = orderBy.filter(s => s.index !== col);
        if (!next) {
            return rest;
        }
        return cur ? orderBy.map(s => (s.index === col ? next : s)) : [...orderBy, next];
    }

    function showPreview(msg) {
        state.preview = msg;
        const dialog = el('div', 'dialog');
        dialog.tabIndex = -1;
        const n = msg.count;
        dialog.append(el('div', 'dialog-title',
            `Submit ${n} statement${n === 1 ? '' : 's'} to ${msg.title} (${msg.summary})?`));
        if (msg.production) {
            dialog.append(el('div', 'dialog-warn', `"${msg.connection}" is a production connection.`));
        }
        const pre = el('pre', 'preview-sql', msg.text);
        dialog.append(pre, el('div', 'dialog-note',
            'The statements run in one transaction, with the values as parameters (written in above only for ' +
            'reading). If a row is not found, everything is rolled back.'));
        const buttons = el('div', 'dialog-buttons');
        const ok = el('button', '', 'Submit');
        ok.title = 'Ctrl+Enter';
        const copy = el('button', 'secondary', 'Copy SQL');
        const cancel = el('button', 'secondary', 'Cancel');
        cancel.title = 'Escape';
        ok.addEventListener('click', () => confirmPreview());
        copy.addEventListener('click', () => vscode.postMessage({ type: 'copySql' }));
        cancel.addEventListener('click', () => closePreview(true));
        buttons.append(ok, copy, cancel);
        dialog.append(buttons);
        dialog.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.key === 'Escape') {
                e.preventDefault();
                closePreview(true);
            } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                confirmPreview();
            }
        });
        overlay.replaceChildren(dialog);
        overlay.style.display = '';
        (msg.production ? cancel : ok).focus();
    }

    function confirmPreview() {
        const p = state.preview;
        closePreview(false);
        if (p) {
            vscode.postMessage({ type: 'confirmSubmit', id: p.id });
        }
    }

    function closePreview(cancelled) {
        if (cancelled && state.preview) {
            vscode.postMessage({ type: 'cancelSubmit' });
        }
        state.preview = null;
        overlay.style.display = 'none';
        overlay.replaceChildren();
        grid.focus();
    }

    // ---------------------------------------------------------------- keys, clipboard

    function onKey(e) {
        if (state.preview) {
            return true;
        }
        const mod = e.ctrlKey || e.metaKey;
        const cur = grid.cursor;
        if (e.key === 'Enter' && mod) {
            submit();
            return true;
        }
        if (e.key === 'Enter' && e.shiftKey) {
            if (cur) {
                openValue(cur.r, cur.c);
            }
            return true;
        }
        if ((e.key === 'F2' || e.key === 'Enter') && cur) {
            editCell(cur.r, cur.c);
            return true;
        }
        if (e.key === 'Delete' && !mod && !e.altKey) {
            deleteRows();
            return true;
        }
        if (e.key === 'Insert' && e.altKey) {
            addRow();
            return true;
        }
        if (mod && e.altKey) {
            // e.code: with Alt held, e.key may be a different character on some layouts
            const actions = { KeyN: () => setSelected(null), KeyD: () => setSelected(DEF), KeyZ: revertSelected };
            if (actions[e.code]) {
                actions[e.code]();
                return true;
            }
            return false;
        }
        if (mod && e.code === 'KeyD') {
            cloneRow();
            return true;
        }
        if (e.key.length === 1 && !mod && !e.altKey && cur && state.editable) {
            editCell(cur.r, cur.c, e.key);
            return true;
        }
        return false;
    }

    let pendingCopy = null;
    document.addEventListener('copy', e => {
        let text = pendingCopy;
        pendingCopy = null;
        if (text === null) {
            const active = document.activeElement;
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.closest('.dialog'))) {
                return; // normal text copy
            }
            text = grid.selectionTsv();
        }
        if (text !== null) {
            e.clipboardData.setData('text/plain', text);
            e.preventDefault();
            vscode.postMessage({ type: 'copied' });
        }
    });

    /** TSV as spreadsheets write it: tabs, line breaks, fields with those quoted in "…". */
    function parseTsv(text) {
        const rows = [];
        let row = [];
        let field = '';
        let i = 0;
        let quoted = false;
        while (i < text.length) {
            const ch = text[i];
            if (quoted) {
                if (ch === '"' && text[i + 1] === '"') {
                    field += '"';
                    i += 2;
                    continue;
                }
                if (ch === '"') {
                    quoted = false;
                } else {
                    field += ch;
                }
                i++;
                continue;
            }
            if (ch === '"' && field === '') {
                quoted = true;
            } else if (ch === '\t') {
                row.push(field);
                field = '';
            } else if (ch === '\n' || ch === '\r') {
                if (ch === '\r' && text[i + 1] === '\n') {
                    i++;
                }
                row.push(field);
                rows.push(row);
                row = [];
                field = '';
            } else {
                field += ch;
            }
            i++;
        }
        if (field !== '' || row.length) {
            row.push(field);
            rows.push(row);
        }
        return rows;
    }

    document.addEventListener('paste', e => {
        const active = document.activeElement;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') || state.preview) {
            return;
        }
        const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        if (!text || !grid.cursor || !needEditable()) {
            return;
        }
        e.preventDefault();
        const block = parseTsv(text);
        const sel = grid.selection();
        const put = (r, c, value) => {
            const row = state.rows[r];
            const col = state.columns[c];
            if (row && col && canEdit(col) && col.editKind !== 'bytes') {
                setCell(row, c, value);
            }
        };
        if (block.length === 1 && block[0].length === 1 && sel) {
            // one value fills every selected cell
            for (const r of sel.rows) {
                for (const c of sel.cols) {
                    put(r, c, block[0][0]);
                }
            }
        } else {
            const { r, c } = grid.cursor;
            block.forEach((line, i) => line.forEach((v, j) => put(r + i, c + j, v)));
        }
        changed(false);
    });

    // ---------------------------------------------------------------- rendering

    function showBanner(text, level) {
        if (!text) {
            banner.style.display = 'none';
            return;
        }
        banner.className = 'banner ' + (level || 'error');
        bannerText.textContent = text;
        banner.style.display = '';
    }

    function renderBar(list) {
        const pending = list || changes();
        const n = { update: 0, insert: 0, delete: 0 };
        for (const c of pending) {
            n[c.kind]++;
        }
        const parts = [];
        if (n.update) {
            parts.push(`${n.update} updated`);
        }
        if (n.insert) {
            parts.push(`${n.insert} new`);
        }
        if (n.delete) {
            parts.push(`${n.delete} deleted`);
        }
        for (const b of [addBtn, cloneBtn, deleteBtn]) {
            b.disabled = !state.editable || state.busy;
        }
        submitBtn.disabled = !pending.length || state.busy;
        submitBtn.textContent = pending.length ? `Submit (${pending.length})` : 'Submit';
        revertBtn.disabled = !pending.length || state.busy;
        reloadBtn.disabled = state.busy;
        const rows = `${state.loaded} row${state.loaded === 1 ? '' : 's'}${state.truncated ? ' (more exist)' : ''}`;
        info.textContent = state.busy ? 'Loading…' : rows + (parts.length ? ` · ${parts.join(', ')}` : '');
        more.style.display = state.done && state.truncated && !state.busy ? '' : 'none';
    }

    // ---------------------------------------------------------------- messages

    function handle(msg) {
        switch (msg.type) {
            case 'init':
                state.title = msg.title;
                state.connection = msg.connection;
                state.columns = msg.columns;
                state.editable = msg.editable;
                state.reason = msg.reason;
                state.keyCols = msg.keyCols;
                state.settings = { ...state.settings, ...msg.settings };
                state.rows = [];
                state.invalid.clear();
                syncView();
                grid.setNullText(state.settings.nullDisplay);
                grid.setData(state.columns, view);
                titleEl.textContent = msg.title;
                titleEl.title = `${msg.connection}: ${msg.title}` +
                    (msg.keyCols.length ? `\nRows identified by ${msg.keyCols.join(', ')}` : '');
                reasonEl.textContent = msg.reason;
                reasonEl.style.display = msg.reason ? '' : 'none';
                setGridContext();
                showBanner(null);
                renderBar();
                break;
            case 'result-reset':
                // the driver's view of the columns: alignment and byte display
                state.columns = state.columns.map((c, i) => ({ ...c, ...(msg.columns[i] || {}), name: c.name,
                    type: c.type }));
                state.rows = [];
                state.invalid.clear();
                state.loaded = 0;
                state.done = false;
                state.orderBy = msg.orderBy || [];
                state.where = msg.where || '';
                where.value = state.where;
                where.classList.toggle('on', Boolean(state.where));
                syncView();
                grid.setData(state.columns, view);
                grid.setSort(state.orderBy);
                renderBar();
                vscode.postMessage({ type: 'pending', changes: [] });
                break;
            case 'rows': {
                const add = msg.rows.map(cur => ({ id: state.nextId++, orig: cur, cur: cur.slice(), deleted: false,
                    changed: new Set() }));
                const firstNew = state.rows.findIndex(r => !r.orig);
                if (firstNew < 0) {
                    state.rows.push(...add);
                    syncView();
                    grid.rowsAppended();
                } else {
                    state.rows.splice(firstNew, 0, ...add);
                    syncView();
                    grid.rowsChanged();
                }
                break;
            }
            case 'result-end':
                state.done = true;
                if (msg.rowCount != null) {
                    state.loaded = msg.rowCount;
                    state.truncated = msg.truncated;
                }
                renderBar();
                break;
            case 'busy':
                state.busy = msg.busy;
                renderBar();
                break;
            case 'message':
                if (msg.level === 'error') {
                    showBanner(msg.text, 'error');
                }
                break;
            case 'refetchCancelled':
                where.value = msg.where || '';
                grid.setSort(msg.orderBy || []);
                break;
            case 'setCell': {
                const row = rowById(msg.rowId);
                if (row) {
                    setCell(row, msg.col, msg.cell);
                    changed(false);
                }
                break;
            }
            case 'invalid': {
                state.invalid.clear();
                for (const err of msg.errors) {
                    const c = err.column ? colIndex(err.column) : -1;
                    if (!state.invalid.has(err.rowId)) {
                        state.invalid.set(err.rowId, new Set());
                    }
                    if (c >= 0) {
                        state.invalid.get(err.rowId).add(c);
                    }
                }
                const first = msg.errors[0];
                const r = state.rows.findIndex(x => x.id === first.rowId);
                if (r >= 0) {
                    grid.select(r, Math.max(0, first.column ? colIndex(first.column) : 0));
                }
                const more = msg.errors.length > 1 ? `\n(${msg.errors.length - 1} more problems are marked)` : '';
                showBanner(`Not submitted. ${first.message}${more}`, 'error');
                grid.invalidate();
                break;
            }
            case 'preview':
                showBanner(null);
                showPreview(msg);
                break;
            case 'submitFailed': {
                showBanner(msg.message, 'error');
                const r = msg.rowId != null ? state.rows.findIndex(x => x.id === msg.rowId) : -1;
                if (r >= 0) {
                    grid.select(r, grid.cursor ? grid.cursor.c : 0);
                }
                break;
            }
            case 'submitted':
                notice(`Submitted: ${msg.summary}.`);
                break;
            case 'menu':
                menu(msg);
                break;
            case 'copyText':
                pendingCopy = msg.text;
                if (!state.preview) {
                    grid.focus();
                }
                vscode.postMessage({ type: 'copyReady', requestId: msg.requestId });
                break;
            case 'settings':
                state.settings = { ...state.settings, ...msg.settings };
                grid.setNullText(state.settings.nullDisplay);
                break;
        }
    }

    function menu(msg) {
        const actions = {
            addRow, cloneRow, deleteRows, submit, revertSelected, loadFile,
            setNull: () => setSelected(null),
            setDefault: () => setSelected(DEF),
            editCell: () => grid.cursor && editCell(grid.cursor.r, grid.cursor.c),
            openValue: () => grid.cursor && openValue(grid.cursor.r, grid.cursor.c),
            copyAs: () => copySelection(msg.format),
        };
        if (actions[msg.action]) {
            actions[msg.action]();
        }
    }

    /** Selected cells with their columns, for "Copy As" on the host. */
    function copySelection(format) {
        const sel = grid.selection();
        if (!sel) {
            return;
        }
        const cell = v => (v && typeof v === 'object' && v.def ? null : v);
        vscode.postMessage({
            type: 'copyData',
            format,
            columns: sel.cols.map(c => state.columns[c]),
            rows: sel.rows.map(r => sel.cols.map(c => cell(state.rows[r].cur[c]))),
        });
    }

    window.addEventListener('message', e => handle(e.data));
    setGridContext();
    showBanner(null);
    reasonEl.style.display = 'none';
    renderBar();
    vscode.postMessage({ type: 'ready' });
})();
