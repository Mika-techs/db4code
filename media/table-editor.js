'use strict';
// Table editor webview: the rows of one table with pending changes. Edits, new rows and deletions stay here until
// Submit; the host turns them into statements, shows them, and runs them in one transaction. The editing itself is
// in edits.js, shared with editable console results.
/* global acquireVsCodeApi, document, window, DbGrid, DbEdits, DbAggregate */

(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const MAX_SUM_CELLS = 200000;

    const state = {
        title: '',
        connection: '',
        columns: [], // table columns (name, type, nullable, editKind, key, …) plus numeric / binary from the driver
        loaded: 0,
        truncated: false,
        done: false,
        orderBy: [],
        where: '',
        busy: false,
        preview: null,
        settings: { nullDisplay: '<null>' },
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
        const b = el('button', 'secondary small' + (cls ? ' ' + cls : ''), text);
        b.title = title;
        b.addEventListener('click', onClick);
        return b;
    }

    // ---------------------------------------------------------------- layout

    const bar = el('div', 'bar');
    const titleEl = el('div', 'title');
    const addBtn = button('Add Row', 'Add a row (Alt+Insert)', () => editor.addRow());
    const cloneBtn = button('Clone Row', 'Copy the current row into a new row (Ctrl+D)', () => editor.cloneRow());
    const deleteBtn = button('Delete Rows', 'Mark the selected rows for deletion (Delete)', () => editor.deleteRows());
    const submitBtn = button('Submit', 'Preview and run the pending changes (Ctrl+Enter)', () => submit(), 'primary');
    const revertBtn = button('Revert', 'Throw away all pending changes', () => {
        editor.revertAll();
        showBanner(null);
    });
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
    const sums = el('div', 'sums');
    const overlay = el('div', 'overlay');
    overlay.style.display = 'none';
    app.append(bar, reasonEl, banner, filter, gridHost, sums, overlay);

    const grid = new DbGrid(gridHost, {
        nullText: state.settings.nullDisplay,
        onOpen: (r, c) => editor.editCell(r, c),
        onKey: e => !state.preview && editor.onKey(e) || Boolean(state.preview),
        onSort: (col, additive) => {
            if (!state.busy) {
                refetch(DbEdits.nextSort(state.orderBy, col, additive), state.where);
            }
        },
        rowClass: r => editor.rowClass(r),
        cellClass: (r, c) => editor.cellClass(r, c),
        onSelect: () => renderSums(),
    });

    const editor = new DbEdits.Editor(grid, {
        changed: structure => changed(structure),
        notice: text => showBanner(text, 'info'),
        openValue: (r, c) => openValue(r, c),
        submit: () => submit(),
    });

    function setGridContext() {
        gridHost.dataset.vscodeContext = JSON.stringify({
            webviewSection: 'grid', editable: editor.editable, fkNavigation: true,
            preventDefaultContextMenuItems: true,
        });
    }

    /** After any change: redraw, update the counts and mirror the changes to the host (for closing the tab). */
    function changed(structure) {
        if (structure) {
            editor.sync();
            grid.rowsChanged();
        } else {
            grid.invalidate();
        }
        const list = editor.changes();
        vscode.postMessage({ type: 'pending', changes: list });
        renderBar(list);
    }

    function renderSums() {
        const v = grid.selectedValues(MAX_SUM_CELLS);
        sums.textContent = !v ? '' : v.cells ? DbAggregate.summaryText(v.cells, v.numeric)
            : `${v.total} cells selected`;
        sums.style.display = sums.textContent ? '' : 'none';
    }

    function openValue(r, c) {
        const row = editor.rows[r];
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
        if (!editor.needEditable() || !grid.cursor) {
            return;
        }
        const row = editor.rows[grid.cursor.r];
        if (row && !row.deleted) {
            vscode.postMessage({ type: 'loadFile', rowId: row.id, col: grid.cursor.c });
        }
    }

    /** Values of the cursor's row by column name (as loaded, for rows that were changed), for following a key. */
    function navigate(direction) {
        const cur = grid.cursor;
        const row = cur && editor.rows[cur.r];
        if (!row) {
            return;
        }
        const data = row.orig || row.cur;
        const values = {};
        state.columns.forEach((c, i) => {
            const v = data[i];
            values[c.name] = v && typeof v === 'object' && v.def ? null : v;
        });
        vscode.postMessage({ type: 'navigate', direction, column: state.columns[cur.c].name, values });
    }

    // ---------------------------------------------------------------- submit, reload

    function submit() {
        if (state.busy || state.preview) {
            return;
        }
        grid.finishEdit(true, 'blur');
        const list = editor.changes();
        if (!list.length) {
            showBanner('Nothing to submit.', 'info');
            return;
        }
        vscode.postMessage({ type: 'submit', changes: list });
    }

    function refetch(orderBy, whereText) {
        if (state.busy) {
            return;
        }
        grid.finishEdit(true, 'blur');
        vscode.postMessage({ type: 'refetch', orderBy, where: whereText, pending: editor.count() });
    }

    function reload() {
        if (state.busy) {
            return;
        }
        grid.finishEdit(true, 'blur');
        vscode.postMessage({ type: 'reload', pending: editor.count() });
    }

    function showPreview(msg) {
        state.preview = msg;
        DbEdits.showPreview(overlay, msg, {
            submit: () => confirmPreview(),
            copy: () => vscode.postMessage({ type: 'copySql' }),
            cancel: () => closePreview(true),
        });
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
        DbEdits.hidePreview(overlay);
        grid.focus();
    }

    // ---------------------------------------------------------------- clipboard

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

    document.addEventListener('paste', e => {
        const active = document.activeElement;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') || state.preview) {
            return;
        }
        const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        if (text && grid.cursor) {
            e.preventDefault();
            editor.paste(text);
        }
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
        const pending = list || editor.changes();
        const parts = DbEdits.summary(pending);
        for (const b of [addBtn, cloneBtn, deleteBtn]) {
            b.disabled = !editor.editable || state.busy;
        }
        submitBtn.disabled = !pending.length || state.busy;
        submitBtn.textContent = pending.length ? `Submit (${pending.length})` : 'Submit';
        revertBtn.disabled = !pending.length || state.busy;
        reloadBtn.disabled = state.busy;
        const rows = `${state.loaded} row${state.loaded === 1 ? '' : 's'}${state.truncated ? ' (more exist)' : ''}`;
        info.textContent = state.busy ? 'Loading…' : rows + (parts ? ` · ${parts}` : '');
        more.style.display = state.done && state.truncated && !state.busy ? '' : 'none';
    }

    // ---------------------------------------------------------------- messages

    function handle(msg) {
        switch (msg.type) {
            case 'init':
                state.title = msg.title;
                state.connection = msg.connection;
                state.columns = msg.columns;
                state.settings = { ...state.settings, ...msg.settings };
                editor.configure({
                    cols: msg.columns.map(c => ({ ...c, source: c.name })),
                    keyCols: msg.keyCols, editable: msg.editable, reason: msg.reason,
                });
                editor.clear();
                grid.setNullText(state.settings.nullDisplay);
                grid.setData(state.columns, editor.view);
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
                editor.clear();
                state.loaded = 0;
                state.done = false;
                state.orderBy = msg.orderBy || [];
                state.where = msg.where || '';
                where.value = state.where;
                where.classList.toggle('on', Boolean(state.where));
                grid.setData(state.columns, editor.view);
                grid.setSort(state.orderBy);
                renderBar();
                vscode.postMessage({ type: 'pending', changes: [] });
                break;
            case 'rows':
                if (editor.append(msg.rows)) {
                    grid.rowsAppended();
                } else {
                    grid.rowsChanged();
                }
                break;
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
                showBanner(msg.text, msg.level === 'error' ? 'error' : 'info');
                break;
            case 'refetchCancelled':
                where.value = msg.where || '';
                grid.setSort(msg.orderBy || []);
                break;
            case 'setCell': {
                const row = editor.rowById(msg.rowId);
                if (row) {
                    editor.setCell(row, msg.col, msg.cell);
                    changed(false);
                }
                break;
            }
            case 'invalid': {
                const first = editor.markInvalid(msg.errors);
                const more = msg.errors.length > 1 ? `\n(${msg.errors.length - 1} more problems are marked)` : '';
                showBanner(`Not submitted. ${first.message}${more}`, 'error');
                break;
            }
            case 'preview':
                showBanner(null);
                showPreview(msg);
                break;
            case 'submitFailed':
                showBanner(msg.message, 'error');
                editor.selectRow(msg.rowId);
                break;
            case 'submitted':
                showBanner(`Submitted: ${msg.summary}.`, 'info');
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
        if (editor.menu(msg.action)) {
            return;
        }
        if (msg.action === 'loadFile') {
            loadFile();
        } else if (msg.action === 'openValue' && grid.cursor) {
            openValue(grid.cursor.r, grid.cursor.c);
        } else if (msg.action === 'copyAs') {
            copySelection(msg.format);
        } else if (msg.action === 'referenced' || msg.action === 'referencing') {
            navigate(msg.action);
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
            rows: sel.rows.map(r => sel.cols.map(c => cell(editor.rows[r].cur[c]))),
        });
    }

    window.addEventListener('message', e => handle(e.data));
    setGridContext();
    showBanner(null);
    reasonEl.style.display = 'none';
    sums.style.display = 'none';
    renderBar();
    vscode.postMessage({ type: 'ready' });
})();
