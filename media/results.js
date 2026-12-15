'use strict';
// Results panel: one tab per result plus an Output tab with messages and errors. A new run replaces the tabs that
// are not pinned. Sorting, filtering and fetching more run on the server through the host.
/* global acquireVsCodeApi, document, window, DbGrid */

(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');

    const state = {
        // { id, title, columns, rows, rowCount, truncated, ms, sql, line, done, pinned, sortable, orderBy, where }
        tabs: [],
        active: 'output',
        messages: [],
        running: false,
        recordView: false,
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

    // ---------------------------------------------------------------- layout

    const bar = el('div', 'bar');
    const tabsEl = el('div', 'tabs');
    const info = el('div', 'info');
    const more = el('button', 'secondary small', 'Fetch more');
    more.title = 'Load the next rows of this result';
    more.addEventListener('click', () => {
        const t = tabById(state.active);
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
    sqlLine.append(sqlText, filter, recordBtn);
    where.addEventListener('keydown', e => {
        const t = tabById(state.active);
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

    const gridHost = el('div', 'grid-host');
    gridHost.dataset.vscodeContext = JSON.stringify({ webviewSection: 'grid', preventDefaultContextMenuItems: true });
    const record = el('div', 'record');
    record.tabIndex = 0;
    const output = el('div', 'output');
    const empty = el('div', 'empty', 'Run a statement from a console (Ctrl+Enter) to see results here.');
    app.append(bar, sqlLine, gridHost, record, output, empty);

    const grid = new DbGrid(gridHost, {
        nullText: state.settings.nullDisplay,
        onOpen: (r, c) => openValue(r, c),
        onKey: e => {
            if (e.key === 'Enter' && e.shiftKey && grid.cursor) {
                openValue(grid.cursor.r, grid.cursor.c);
                return true;
            }
            return false;
        },
        onSort: (col, additive) => {
            const t = tabById(state.active);
            if (t && t.sortable && !state.running) {
                refetch(t, nextSort(t.orderBy, col, additive), t.where);
            }
        },
    });

    // Copying goes through the browser's own copy event, like copying text in the editor. Writing the clipboard from
    // the extension host did not reach the system clipboard everywhere (seen on Wayland). Ctrl+C triggers the event
    // directly; "Copy As" formats on the host, which then runs VS Code's copy command to trigger it.
    let pendingCopy = null;
    document.addEventListener('copy', e => {
        let text = pendingCopy;
        pendingCopy = null;
        if (text === null) {
            const active = document.activeElement;
            if (active === where || (active && active.closest && active.closest('.record'))) {
                return; // normal text copy
            }
            text = tabById(state.active) ? grid.selectionTsv() : null;
        }
        if (text !== null) {
            e.clipboardData.setData('text/plain', text);
            e.preventDefault();
            vscode.postMessage({ type: 'copied' });
        }
    });

    /** Selected cells with their columns, for "Copy As" on the host. */
    function copySelection(format) {
        const t = tabById(state.active);
        const sel = t && grid.selection();
        if (!sel) {
            return;
        }
        vscode.postMessage({
            type: 'copyData',
            format,
            resultId: t.id,
            columns: sel.cols.map(c => t.columns[c]),
            rows: sel.rows.map(r => sel.cols.map(c => t.rows[r][c])),
        });
    }

    function menu(msg) {
        const t = tabById(state.active);
        if (!t) {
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
        }
    }

    function openValue(r, c) {
        const t = tabById(state.active);
        if (t && t.rows[r]) {
            vscode.postMessage({ type: 'openValue', cell: t.rows[r][c], column: t.columns[c], row: r });
        }
    }

    // ---------------------------------------------------------------- record view

    function setRecordView(on) {
        state.recordView = on;
        const t = tabById(state.active);
        if (t && !grid.cursor && t.rows.length) {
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
        const t = tabById(state.active);
        recordBtn.classList.toggle('on', state.recordView);
        gridHost.style.display = t && !state.recordView ? '' : 'none';
        record.style.display = t && state.recordView ? '' : 'none';
        if (t && state.recordView) {
            renderRecord(t);
        }
    }

    function moveRecord(delta) {
        const t = tabById(state.active);
        if (!t || !t.rows.length) {
            return;
        }
        const cur = grid.cursor || { r: 0, c: 0 };
        grid.select(cur.r + delta, cur.c);
        renderRecord(t);
    }

    function renderRecord(t) {
        const r = grid.cursor ? grid.cursor.r : 0;
        const data = t.rows[r];
        const nav = el('div', 'record-nav');
        const prev = el('button', 'secondary small', '◀');
        prev.title = 'Previous row (Up)';
        prev.disabled = r <= 0;
        prev.addEventListener('click', () => moveRecord(-1));
        const next = el('button', 'secondary small', '▶');
        next.title = 'Next row (Down)';
        next.disabled = r >= t.rows.length - 1;
        next.addEventListener('click', () => moveRecord(1));
        nav.append(prev, el('span', '', data ? `Row ${r + 1} of ${t.rows.length}` : 'No rows'), next);
        const table = el('div', 'record-table');
        if (data) {
            t.columns.forEach((c, i) => {
                const v = data[i];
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

    function refetch(t, orderBy, whereText) {
        if (state.running) {
            return;
        }
        vscode.postMessage({ type: 'refetch', resultId: t.id, orderBy, where: whereText });
    }

    function firstLine(sql) {
        const line = (sql || '').split('\n').find(l => l.trim()) || '';
        return line.length > 120 ? line.slice(0, 119) + '…' : line;
    }

    function tabById(id) {
        return state.tabs.find(t => t.id === id);
    }

    function closeTab(t) {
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
            const b = el('div', 'tab' + (t.id === state.active ? ' active' : '') + (t.pinned ? ' pinned' : ''));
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
        const t = tabById(state.active);
        more.style.display = t && t.done && t.truncated && !state.running ? '' : 'none';
    }

    function renderInfo() {
        const t = tabById(state.active);
        renderMore();
        if (!t) {
            info.textContent = state.running ? 'Running…' : '';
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
        if (t) {
            renderSqlLine(t);
            grid.setData(t.columns, t.rows);
            grid.setSort(t.sortable ? t.orderBy : []);
            if (state.recordView && t.rows.length) {
                grid.select(0, 0);
            }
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

    function tabTitle(columns) {
        const tables = [...new Set(columns.map(c => c.table).filter(Boolean))];
        const base = tables.length === 1 ? tables[0] : 'Result';
        let n = 1;
        let title = base;
        while (state.tabs.some(t => t.title === title)) {
            n++;
            title = `${base} (${n})`;
        }
        return title;
    }

    function handle(msg) {
        switch (msg.type) {
            case 'menu':
                menu(msg);
                break;
            case 'copyText':
                pendingCopy = msg.text;
                grid.focus();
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
                break;
            }
            case 'result-start': {
                const t = {
                    id: msg.resultId,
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
                };
                state.tabs.push(t);
                if (!runHadResult) {
                    runHadResult = true;
                    activate(t.id);
                } else {
                    renderTabs();
                }
                break;
            }
            case 'result-reset': {
                const t = tabById(msg.resultId);
                if (t) {
                    Object.assign(t, { columns: msg.columns, rows: [], rowCount: null, done: false,
                        orderBy: msg.orderBy || [], where: msg.where || '' });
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
                    if (state.active === t.id) {
                        grid.rowsAppended();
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
                break;
            case 'replay':
                state.messages = msg.messages.map(m => ({ ...m, fresh: false }));
                state.tabs = [];
                runHadResult = false;
                for (const r of msg.results) {
                    for (const e of r.events) {
                        handle(e.type === 'result-start' ? { ...e, pinned: r.pinned } : e);
                    }
                }
                if (!msg.results.length) {
                    activate('output');
                }
                break;
        }
    }

    window.addEventListener('message', e => handle(e.data));
    activate('output');
    vscode.postMessage({ type: 'ready' });
})();
