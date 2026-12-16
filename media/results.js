'use strict';
// Results panel: one tab per result plus an Output tab with messages and errors. A new run replaces the tabs that
// are not pinned. Sorting, filtering and fetching more run on the server through the host. A plain SELECT of one
// table that includes the table's key can be edited in place (edits.js); Explain shows the plan as a tree.
/* global acquireVsCodeApi, document, window, DbGrid, DbEdits, DbAggregate */

(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const MAX_SUM_CELLS = 200000;

    const state = {
        // { id, kind: 'grid'|'plan', title, columns, rows, rowCount, truncated, ms, sql, line, done, pinned,
        //   sortable, orderBy, where, edit: DbEdits.Editor|null, plan, raw, collapsed: Set }
        tabs: [],
        active: 'output',
        messages: [],
        running: false,
        recordView: false,
        preview: null, // { resultId, … } while the submit preview is open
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
    const tabsEl = el('div', 'tabs');
    const info = el('div', 'info');
    const more = el('button', 'secondary small', 'Fetch more');
    more.title = 'Load the next rows of this result';
    more.addEventListener('click', () => {
        const t = activeTab();
        if (t) {
            vscode.postMessage({ type: 'fetchMore', resultId: t.id });
        }
    });
    const cancel = el('button', 'secondary small stop', 'Stop');
    cancel.title = 'Cancel the running statement';
    cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
    bar.append(tabsEl, info, more, cancel);

    const sqlLine = el('div', 'sqlline');
    const sqlText = el('div', 'sqltext');
    const editBar = el('div', 'editbar');
    const addBtn = button('+', 'Add a row (Alt+Insert)', () => withEditor(ed => ed.addRow()));
    const deleteBtn = button('−', 'Mark the selected rows for deletion (Delete)', () => withEditor(ed => ed.deleteRows()));
    const submitBtn = button('Submit', 'Preview and run the pending changes (Ctrl+Enter)', () => submit(), 'primary');
    const revertBtn = button('Revert', 'Throw away all pending changes', () => withEditor(ed => {
        ed.revertAll();
        showBanner(null);
    }));
    editBar.append(addBtn, deleteBtn, submitBtn, revertBtn);
    const filter = el('div', 'filter');
    const whereLabel = el('label', 'where-label', 'WHERE');
    const where = el('input', 'where');
    where.placeholder = 'condition, Enter to apply';
    where.spellcheck = false;
    whereLabel.htmlFor = 'where';
    where.id = 'where';
    filter.append(whereLabel, where);
    const recordBtn = el('button', 'secondary small toggle', 'Record');
    recordBtn.title = 'Show the current row vertically (Escape returns to the grid)';
    recordBtn.addEventListener('click', () => setRecordView(!state.recordView));
    sqlLine.append(sqlText, editBar, filter, recordBtn);
    where.addEventListener('keydown', e => {
        const t = activeTab();
        if (!t) {
            return;
        }
        if (e.key === 'Enter') {
            e.preventDefault();
            refetch(t, t.orderBy, where.value.trim());
        } else if (e.key === 'Escape') {
            where.value = t.where || '';
            grid.focus();
        }
    });

    const banner = el('div', 'banner');
    const bannerText = el('div', 'banner-text');
    const bannerClose = el('span', 'tab-btn banner-close', '×');
    bannerClose.title = 'Dismiss';
    bannerClose.addEventListener('click', () => showBanner(null));
    banner.append(bannerText, bannerClose);

    const gridHost = el('div', 'grid-host');
    const sums = el('div', 'sums');
    const record = el('div', 'record');
    record.tabIndex = 0;
    const planEl = el('div', 'plan');
    const output = el('div', 'output');
    const empty = el('div', 'empty', 'Run a statement from a console (Ctrl+Enter) to see results here.');
    const overlay = el('div', 'overlay');
    overlay.style.display = 'none';
    app.append(bar, sqlLine, banner, gridHost, sums, record, planEl, output, empty, overlay);

    const grid = new DbGrid(gridHost, {
        nullText: state.settings.nullDisplay,
        onOpen: (r, c) => {
            const t = activeTab();
            if (t && t.edit) {
                t.edit.editCell(r, c);
            } else {
                openValue(r, c);
            }
        },
        onKey: e => {
            const t = activeTab();
            if (state.preview) {
                return true;
            }
            if (t && t.edit) {
                return t.edit.onKey(e);
            }
            if (e.key === 'Enter' && e.shiftKey && grid.cursor) {
                openValue(grid.cursor.r, grid.cursor.c);
                return true;
            }
            return false;
        },
        onSort: (col, additive) => {
            const t = activeTab();
            if (t && t.sortable && !state.running) {
                refetch(t, DbEdits.nextSort(t.orderBy, col, additive), t.where);
            }
        },
        rowClass: r => {
            const t = activeTab();
            return t && t.edit ? t.edit.rowClass(r) : '';
        },
        cellClass: (r, c) => {
            const t = activeTab();
            return t && t.edit ? t.edit.cellClass(r, c) : '';
        },
        onSelect: () => renderSums(),
    });

    /** The rows the grid shows: with editing, the current values (pending changes included). */
    function rowsOf(t) {
        return t.edit ? t.edit.view : t.rows;
    }

    function activeTab() {
        return tabById(state.active);
    }

    function withEditor(fn) {
        const t = activeTab();
        if (t && t.edit) {
            fn(t.edit);
        }
    }

    // Copying goes through the browser's own copy event, like copying text in the editor. Writing the clipboard from
    // the extension host did not reach the system clipboard everywhere (seen on Wayland). Ctrl+C triggers the event
    // directly; "Copy As" formats on the host, which then runs VS Code's copy command to trigger it.
    let pendingCopy = null;
    document.addEventListener('copy', e => {
        let text = pendingCopy;
        pendingCopy = null;
        if (text === null) {
            const active = document.activeElement;
            if (active === where || (active && active.closest &&
                (active.closest('.record') || active.closest('.dialog') || active.tagName === 'TEXTAREA'))) {
                return; // normal text copy
            }
            const t = activeTab();
            text = t && t.kind === 'grid' ? grid.selectionTsv() : null;
        }
        if (text !== null) {
            e.clipboardData.setData('text/plain', text);
            e.preventDefault();
            vscode.postMessage({ type: 'copied' });
        }
    });

    document.addEventListener('paste', e => {
        const active = document.activeElement;
        const t = activeTab();
        if (!t || !t.edit || state.preview || (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA'))) {
            return;
        }
        const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        if (text && grid.cursor) {
            e.preventDefault();
            t.edit.paste(text);
        }
    });

    function plainCell(v) {
        return v && typeof v === 'object' && v.def ? null : v;
    }

    /** Selected cells with their columns, for "Copy As" on the host. */
    function copySelection(format) {
        const t = activeTab();
        const sel = t && t.kind === 'grid' && grid.selection();
        if (!sel) {
            return;
        }
        const rows = rowsOf(t);
        vscode.postMessage({
            type: 'copyData',
            format,
            resultId: t.id,
            columns: sel.cols.map(c => t.columns[c]),
            rows: sel.rows.map(r => sel.cols.map(c => plainCell(rows[r][c]))),
        });
    }

    function menu(msg) {
        const t = activeTab();
        if (!t) {
            return;
        }
        if (t.edit && t.edit.menu(msg.action)) {
            return;
        }
        if (msg.action === 'copyAs') {
            copySelection(msg.format);
        } else if (msg.action === 'openValue' && grid.cursor) {
            openValue(grid.cursor.r, grid.cursor.c);
        } else if (msg.action === 'recordView') {
            setRecordView(!state.recordView);
        } else if (msg.action === 'export') {
            vscode.postMessage({ type: 'exportResult', resultId: t.id });
        } else if ((msg.action === 'referenced' || msg.action === 'referencing') && grid.cursor) {
            const row = t.edit ? t.edit.rows[grid.cursor.r] : null;
            const data = row ? row.orig || row.cur : t.rows[grid.cursor.r];
            if (data) {
                vscode.postMessage({ type: 'navigate', resultId: t.id, direction: msg.action, col: grid.cursor.c,
                    row: data.map(plainCell) });
            }
        }
    }

    function openValue(r, c) {
        const t = activeTab();
        const rows = t ? rowsOf(t) : [];
        if (t && rows[r]) {
            vscode.postMessage({ type: 'openValue', cell: plainCell(rows[r][c]), column: t.columns[c], row: r });
        }
    }

    // ---------------------------------------------------------------- editing

    function attachEditor(t, info) {
        t.editInfo = info;
        const ed = new DbEdits.Editor(grid, {
            changed: structure => editChanged(t, structure),
            notice: text => {
                if (state.active === t.id) {
                    showBanner(text, 'info');
                }
            },
            openValue: (r, c) => openValue(r, c),
            submit: () => submit(),
        });
        ed.configure({ cols: info.cols, keyCols: info.keyCols, editable: info.editable, reason: info.reason });
        ed.append(t.rows);
        t.edit = ed;
        if (state.active === t.id) {
            grid.setData(t.columns, ed.view);
            grid.setSort(t.sortable ? t.orderBy : []);
            setGridContext(t);
            renderEditBar();
        }
    }

    function editChanged(t, structure) {
        if (state.active === t.id) {
            if (structure) {
                t.edit.sync();
                grid.rowsChanged();
            } else {
                grid.invalidate();
            }
            renderEditBar();
        }
        renderTabs();
        vscode.postMessage({ type: 'pending', resultId: t.id, count: t.edit.count() });
    }

    function submit() {
        const t = activeTab();
        if (!t || !t.edit || state.preview || state.running) {
            return;
        }
        grid.finishEdit(true, 'blur');
        const list = t.edit.changes();
        if (!list.length) {
            showBanner('Nothing to submit.', 'info');
            return;
        }
        vscode.postMessage({ type: 'submitEdits', resultId: t.id, changes: list });
    }

    function showPreview(msg) {
        state.preview = msg;
        DbEdits.showPreview(overlay, msg, {
            submit: () => {
                const p = state.preview;
                closePreview(false);
                if (p) {
                    vscode.postMessage({ type: 'confirmSubmit', resultId: p.resultId, id: p.id });
                }
            },
            copy: () => vscode.postMessage({ type: 'copySql', resultId: msg.resultId }),
            cancel: () => closePreview(true),
        });
    }

    function closePreview(cancelled) {
        if (cancelled && state.preview) {
            vscode.postMessage({ type: 'cancelSubmit', resultId: state.preview.resultId });
        }
        state.preview = null;
        DbEdits.hidePreview(overlay);
        grid.focus();
    }

    function setGridContext(t) {
        const fromTable = Boolean(t && t.columns.some(c => c.table && c.column));
        gridHost.dataset.vscodeContext = JSON.stringify({
            webviewSection: 'grid', editable: Boolean(t && t.edit && t.edit.editable), fkNavigation: fromTable,
            preventDefaultContextMenuItems: true,
        });
    }

    function renderEditBar() {
        const t = activeTab();
        const on = Boolean(t && t.edit && t.edit.editable && !state.recordView);
        editBar.style.display = on ? '' : 'none';
        if (!on) {
            return;
        }
        const n = t.edit.count();
        submitBtn.disabled = !n || state.running;
        submitBtn.textContent = n ? `Submit (${n})` : 'Submit';
        revertBtn.disabled = !n;
        addBtn.disabled = state.running;
        deleteBtn.disabled = state.running;
        const parts = DbEdits.summary(t.edit.changes());
        editBar.title = `Edit rows of ${t.editInfo.title}` + (parts ? ` · ${parts}` : '');
    }

    function showBanner(text, level) {
        if (!text) {
            banner.style.display = 'none';
            return;
        }
        banner.className = 'banner ' + (level || 'error');
        bannerText.textContent = text;
        banner.style.display = '';
    }

    function renderSums() {
        const t = activeTab();
        const v = t && t.kind === 'grid' && !state.recordView ? grid.selectedValues(MAX_SUM_CELLS) : null;
        sums.textContent = !v ? '' : v.cells ? DbAggregate.summaryText(v.cells, v.numeric)
            : `${v.total} cells selected`;
        sums.style.display = sums.textContent ? '' : 'none';
    }

    // ---------------------------------------------------------------- record view

    function setRecordView(on) {
        state.recordView = on;
        const t = activeTab();
        if (t && !grid.cursor && rowsOf(t).length) {
            grid.select(0, 0);
        }
        showBody();
        if (on) {
            record.focus();
        } else {
            grid.focus();
        }
    }

    function showBody() {
        const t = activeTab();
        const isGrid = Boolean(t && t.kind === 'grid');
        recordBtn.classList.toggle('on', state.recordView);
        recordBtn.style.display = isGrid ? '' : 'none';
        gridHost.style.display = isGrid && !state.recordView ? '' : 'none';
        record.style.display = isGrid && state.recordView ? '' : 'none';
        planEl.style.display = t && t.kind === 'plan' ? '' : 'none';
        if (isGrid && state.recordView) {
            renderRecord(t);
        }
        renderEditBar();
        renderSums();
    }

    function moveRecord(delta) {
        const t = activeTab();
        if (!t || !rowsOf(t).length) {
            return;
        }
        const cur = grid.cursor || { r: 0, c: 0 };
        grid.select(cur.r + delta, cur.c);
        renderRecord(t);
    }

    function renderRecord(t) {
        const rows = rowsOf(t);
        const r = grid.cursor ? grid.cursor.r : 0;
        const data = rows[r];
        const nav = el('div', 'record-nav');
        const prev = el('button', 'secondary small', '◀');
        prev.title = 'Previous row (Up)';
        prev.disabled = r <= 0;
        prev.addEventListener('click', () => moveRecord(-1));
        const next = el('button', 'secondary small', '▶');
        next.title = 'Next row (Down)';
        next.disabled = r >= rows.length - 1;
        next.addEventListener('click', () => moveRecord(1));
        nav.append(prev, el('span', '', data ? `Row ${r + 1} of ${rows.length}` : 'No rows'), next);
        const table = el('div', 'record-table');
        if (data) {
            t.columns.forEach((c, i) => {
                const v = plainCell(data[i]);
                const name = el('div', 'record-name', c.name);
                name.title = `${c.type}${c.table ? ` · ${c.table}` : ''}`;
                let value;
                if (v === null || v === undefined) {
                    value = el('div', 'record-value null', state.settings.nullDisplay);
                } else {
                    value = el('div', 'record-value' + (typeof v === 'object' ? ' bin' : ''),
                        typeof v === 'object' ? DbGrid.displayText(v) : v);
                    const open = el('span', 'link record-open', 'Open');
                    open.title = 'Open the value in an editor (Shift+Enter in the grid)';
                    open.addEventListener('click', () => openValue(r, i));
                    value.prepend(open);
                }
                table.append(name, value);
            });
        }
        record.replaceChildren(nav, table);
    }

    record.addEventListener('keydown', e => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            e.preventDefault();
            moveRecord(-1);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            e.preventDefault();
            moveRecord(1);
        } else if (e.key === 'Escape') {
            setRecordView(false);
        }
    });

    // ---------------------------------------------------------------- plan

    function formatCost(n) {
        return n >= 1000 ? Math.round(n).toLocaleString('en-US') : String(Math.round(n * 100) / 100);
    }

    function renderPlan(t) {
        const tools = el('div', 'plan-tools');
        tools.append(
            button('Raw JSON', 'Open the plan as the server returned it', () => vscode.postMessage({
                type: 'openValue', cell: t.raw, column: { name: 'plan', type: 'json' }, row: 0,
            })),
            el('span', 'plan-note', 'Costs and rows are the server\'s estimates. ⚠ marks full table scans, ' +
                'file sorts and temporary tables. Hover a step for all its details.'));
        const head = el('div', 'plan-row plan-head');
        head.append(el('div', 'plan-name', 'Step'), el('div', 'plan-rows', 'Rows'), el('div', 'plan-cost', 'Cost'));
        const list = el('div', 'plan-list');
        const max = t.plan.maxCost || 0;
        const walk = (node, depth, path) => {
            const row = el('div', 'plan-row' + (node.warn ? ' warn' : ''));
            const name = el('div', 'plan-name');
            name.style.paddingLeft = (depth * 16 + 4) + 'px';
            const open = !t.collapsed.has(path);
            const toggle = el('span', 'plan-toggle', node.children.length ? (open ? '▾' : '▸') : '');
            if (node.children.length) {
                toggle.addEventListener('click', () => {
                    if (open) {
                        t.collapsed.add(path);
                    } else {
                        t.collapsed.delete(path);
                    }
                    renderPlan(t);
                });
            }
            name.append(toggle, el('span', 'plan-label', (node.warn ? '⚠ ' : '') + node.label));
            if (node.detail) {
                name.append(el('span', 'plan-detail', node.detail));
            }
            const cost = el('div', 'plan-cost');
            if (node.cost !== null && node.cost !== undefined) {
                const barEl = el('div', 'plan-bar');
                barEl.style.width = (max > 0 ? Math.max(1, node.cost / max * 100) : 0) + '%';
                cost.append(barEl, el('span', 'plan-cost-text', formatCost(node.cost)));
            }
            row.append(name, el('div', 'plan-rows', node.rows ?? ''), cost);
            row.title = node.props.map(([k, v]) => `${k}: ${v}`).join('\n');
            list.append(row);
            if (open) {
                node.children.forEach((child, i) => walk(child, depth + 1, `${path}.${i}`));
            }
        };
        walk(t.plan.root, 0, '0');
        planEl.replaceChildren(tools, head, list);
    }

    // ---------------------------------------------------------------- tabs

    function refetch(t, orderBy, whereText) {
        if (state.running) {
            return;
        }
        grid.finishEdit(true, 'blur');
        vscode.postMessage({ type: 'refetch', resultId: t.id, orderBy, where: whereText,
            pending: t.edit ? t.edit.count() : 0 });
    }

    function firstLine(sql) {
        const line = (sql || '').split('\n').find(l => l.trim()) || '';
        return line.length > 120 ? line.slice(0, 119) + '…' : line;
    }

    function tabById(id) {
        return state.tabs.find(t => t.id === id);
    }

    /** Closes a tab; one with pending changes is asked about on the host first. */
    function closeTab(t, confirmed) {
        if (!confirmed && t.edit && t.edit.count()) {
            vscode.postMessage({ type: 'confirmClose', resultId: t.id, count: t.edit.count() });
            return;
        }
        state.tabs = state.tabs.filter(x => x !== t);
        vscode.postMessage({ type: 'close', resultId: t.id });
        if (state.active === t.id) {
            const next = state.tabs[state.tabs.length - 1];
            activate(next ? next.id : 'output');
        } else {
            renderTabs();
        }
    }

    function renderTabs() {
        const items = [{ id: 'output', title: 'Output' }, ...state.tabs];
        tabsEl.replaceChildren(...items.map(t => {
            const pending = t.edit && t.edit.count();
            const b = el('div', 'tab' + (t.id === state.active ? ' active' : '') + (t.pinned ? ' pinned' : '') +
                (pending ? ' has-changes' : ''));
            b.append(el('span', 'title', t.title));
            if (t.id === 'output' && state.messages.some(m => m.level === 'error' && m.fresh)) {
                b.classList.add('has-error');
            }
            if (t.id !== 'output') {
                b.title = `${firstLine(t.sql)}\nMiddle-click closes the tab.`;
                const pin = el('span', 'tab-btn pin', t.pinned ? '●' : '○');
                pin.title = t.pinned
                    ? 'Unpin: the next run may replace this tab'
                    : 'Pin: keep this tab on the next run';
                pin.addEventListener('mousedown', e => {
                    e.stopPropagation();
                    t.pinned = !t.pinned;
                    vscode.postMessage({ type: 'pin', resultId: t.id, pinned: t.pinned });
                    renderTabs();
                });
                const close = el('span', 'tab-btn close', '×');
                close.title = 'Close';
                close.addEventListener('mousedown', e => {
                    e.stopPropagation();
                    closeTab(t);
                });
                b.append(pin, close);
            }
            b.addEventListener('mousedown', e => {
                if (e.button === 0) {
                    activate(t.id);
                } else if (e.button === 1 && t.id !== 'output') {
                    e.preventDefault();
                    closeTab(t);
                }
            });
            return b;
        }));
        cancel.style.display = state.running ? '' : 'none';
        renderMore();
    }

    function renderMore() {
        const t = activeTab();
        more.style.display = t && t.kind === 'grid' && t.done && t.truncated && !state.running ? '' : 'none';
    }

    function renderInfo() {
        const t = activeTab();
        renderMore();
        if (!t) {
            info.textContent = state.running ? 'Running…' : '';
            return;
        }
        if (t.kind === 'plan') {
            info.textContent = t.ms != null ? `plan · ${t.ms} ms` : 'plan';
            return;
        }
        const n = t.rowCount ?? t.rows.length;
        const rows = `${n} row${n === 1 ? '' : 's'}`;
        info.textContent = t.done
            ? `${rows}${t.truncated ? ' (more exist)' : ''}${t.ms != null ? ` · ${t.ms} ms` : ''}`
            : `${rows} · running…`;
    }

    function renderSqlLine(t) {
        sqlText.replaceChildren();
        const link = el('span', 'link', `line ${t.line + 1}`);
        link.title = 'Show in console';
        link.addEventListener('click', () => vscode.postMessage({ type: 'reveal', resultId: t.id, line: t.line }));
        sqlText.append(link, el('span', 'sql', ' ' + firstLine(t.sql)));
        sqlText.title = t.sql || '';
        filter.style.display = t.sortable ? '' : 'none';
        where.value = t.where || '';
        where.classList.toggle('on', Boolean(t.where));
    }

    function activate(id) {
        if (state.active !== id) {
            showBanner(null);
        }
        state.active = id;
        const t = tabById(id);
        if (id === 'output') {
            for (const m of state.messages) {
                m.fresh = false;
            }
        }
        output.style.display = id === 'output' ? '' : 'none';
        sqlLine.style.display = t ? '' : 'none';
        empty.style.display = id === 'output' && !state.messages.length ? '' : 'none';
        if (t && t.kind === 'grid') {
            renderSqlLine(t);
            grid.setData(t.columns, rowsOf(t));
            grid.setSort(t.sortable ? t.orderBy : []);
            setGridContext(t);
            if (state.recordView && rowsOf(t).length) {
                grid.select(0, 0);
            }
        } else if (t) {
            renderSqlLine(t);
            renderPlan(t);
        }
        showBody();
        if (!t) {
            renderOutput();
        }
        renderTabs();
        renderInfo();
    }

    function messageRow(m) {
        const row = el('div', 'msg ' + m.level);
        row.append(el('span', 'time', m.time));
        if (m.line !== undefined && m.line !== null) {
            const link = el('span', 'link', `line ${m.line + 1}`);
            link.addEventListener('click', () => vscode.postMessage({ type: 'reveal', line: m.line, uri: m.uri }));
            row.append(link);
        }
        if (m.sql) {
            row.append(el('span', 'sql', firstLine(m.sql)));
        }
        row.append(el('div', 'text', m.text));
        return row;
    }

    function renderOutput() {
        output.replaceChildren(...state.messages.map(messageRow));
        output.scrollTop = output.scrollHeight;
    }

    // ---------------------------------------------------------------- events

    let runHadResult = false;

    function tabTitle(columns, fallback) {
        const tables = [...new Set(columns.map(c => c.table).filter(Boolean))];
        const base = tables.length === 1 ? tables[0] : fallback || 'Result';
        let n = 1;
        let title = base;
        while (state.tabs.some(t => t.title === title)) {
            n++;
            title = `${base} (${n})`;
        }
        return title;
    }

    function addTab(t) {
        state.tabs.push(t);
        if (!runHadResult) {
            runHadResult = true;
            activate(t.id);
        } else {
            renderTabs();
        }
    }

    function handle(msg) {
        switch (msg.type) {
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
            case 'run-start':
                state.tabs = state.tabs.filter(t => t.pinned);
                state.running = true;
                runHadResult = false;
                activate('output');
                break;
            case 'fetch-start': {
                state.running = true;
                const t = tabById(msg.resultId);
                if (t) {
                    t.done = false;
                }
                renderTabs();
                renderInfo();
                renderEditBar();
                break;
            }
            case 'result-start':
                addTab({
                    id: msg.resultId,
                    kind: 'grid',
                    title: tabTitle(msg.columns),
                    columns: msg.columns,
                    rows: [],
                    rowCount: null,
                    sql: msg.sql,
                    line: msg.line,
                    done: false,
                    pinned: Boolean(msg.pinned),
                    sortable: Boolean(msg.sortable),
                    orderBy: msg.orderBy || [],
                    where: msg.where || '',
                    edit: null,
                });
                break;
            case 'plan':
                addTab({
                    id: msg.resultId,
                    kind: 'plan',
                    title: tabTitle([], 'Plan'),
                    columns: [],
                    rows: [],
                    sql: msg.sql,
                    line: msg.line,
                    ms: msg.ms,
                    done: true,
                    pinned: Boolean(msg.pinned),
                    plan: msg.plan,
                    raw: msg.raw,
                    collapsed: new Set(),
                });
                break;
            case 'result-editable': {
                const t = tabById(msg.resultId);
                if (t && t.kind === 'grid') {
                    attachEditor(t, msg.edit);
                }
                break;
            }
            case 'result-reset': {
                const t = tabById(msg.resultId);
                if (t) {
                    Object.assign(t, { columns: msg.columns, rows: [], rowCount: null, done: false,
                        orderBy: msg.orderBy || [], where: msg.where || '' });
                    if (t.edit) {
                        t.edit.clear();
                        vscode.postMessage({ type: 'pending', resultId: t.id, count: 0 });
                    }
                    if (state.active === t.id) {
                        activate(t.id);
                    }
                }
                break;
            }
            case 'rows': {
                const t = tabById(msg.resultId);
                if (t) {
                    for (const r of msg.rows) {
                        t.rows.push(r);
                    }
                    const appended = t.edit ? t.edit.append(msg.rows) : true;
                    if (state.active === t.id) {
                        if (appended) {
                            grid.rowsAppended();
                        } else {
                            grid.rowsChanged();
                        }
                        renderInfo();
                        if (state.recordView && t.rows.length === msg.rows.length) {
                            grid.select(0, 0);
                            renderRecord(t);
                        }
                    }
                }
                break;
            }
            case 'result-end': {
                const t = tabById(msg.resultId);
                if (t) {
                    Object.assign(t, { done: true, rowCount: msg.rowCount, truncated: msg.truncated, ms: msg.ms });
                    if (state.active === t.id) {
                        renderInfo();
                    }
                }
                break;
            }
            case 'message': {
                const m = { ...msg, time: msg.time || new Date().toLocaleTimeString(), fresh: true };
                state.messages.push(m);
                if (state.messages.length > 1000) {
                    state.messages.shift();
                }
                if (state.active === 'output') {
                    output.append(messageRow(m));
                    output.scrollTop = output.scrollHeight;
                    empty.style.display = 'none';
                } else if (m.level === 'error') {
                    activate('output');
                }
                renderTabs();
                break;
            }
            case 'run-end':
                state.running = false;
                renderTabs();
                renderInfo();
                renderEditBar();
                break;
            case 'refetchCancelled': {
                const t = tabById(msg.resultId);
                if (t && state.active === t.id) {
                    where.value = t.where || '';
                    grid.setSort(t.orderBy);
                }
                break;
            }
            case 'closeConfirmed': {
                const t = tabById(msg.resultId);
                if (t) {
                    closeTab(t, true);
                }
                break;
            }
            case 'preview':
                if (msg.resultId === state.active) {
                    showBanner(null);
                    showPreview(msg);
                }
                break;
            case 'invalid': {
                const t = tabById(msg.resultId);
                if (t && t.edit && state.active === t.id) {
                    const first = t.edit.markInvalid(msg.errors);
                    const extra = msg.errors.length > 1 ? `\n(${msg.errors.length - 1} more problems are marked)` : '';
                    showBanner(`Not submitted. ${first.message}${extra}`, 'error');
                }
                break;
            }
            case 'submitFailed': {
                const t = tabById(msg.resultId);
                if (t && t.edit && state.active === t.id) {
                    showBanner(msg.message, 'error');
                    t.edit.selectRow(msg.rowId);
                }
                break;
            }
            case 'submitted':
                if (msg.resultId === state.active) {
                    showBanner(`Submitted: ${msg.summary}.`, 'info');
                }
                break;
            case 'replay':
                state.messages = msg.messages.map(m => ({ ...m, fresh: false }));
                state.tabs = [];
                runHadResult = false;
                for (const r of msg.results) {
                    for (const e of r.events) {
                        handle(e.type === 'result-start' || e.type === 'plan' ? { ...e, pinned: r.pinned } : e);
                    }
                    if (r.edit) {
                        handle({ type: 'result-editable', resultId: r.events[0].resultId, edit: r.edit });
                    }
                }
                if (!msg.results.length) {
                    activate('output');
                }
                break;
        }
    }

    window.addEventListener('message', e => handle(e.data));
    showBanner(null);
    activate('output');
    vscode.postMessage({ type: 'ready' });
})();
