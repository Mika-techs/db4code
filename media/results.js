'use strict';
// Results panel: one tab per result set of the last run plus an Output tab with messages and errors.
/* global acquireVsCodeApi, document, window, DbGrid */

(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');

    const state = {
        tabs: [], // { id, title, columns, rows, rowCount, truncated, ms, sql, line, done }
        active: 'output',
        messages: [],
        running: false,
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
    const cancel = el('button', 'secondary stop', 'Stop');
    cancel.title = 'Cancel the running statement';
    cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
    bar.append(tabsEl, info, cancel);

    const sqlLine = el('div', 'sqlline');
    const gridHost = el('div', 'grid-host');
    const output = el('div', 'output');
    const empty = el('div', 'empty', 'Run a statement from a console (Ctrl+Enter) to see results here.');
    app.append(bar, sqlLine, gridHost, output, empty);

    const grid = new DbGrid(gridHost, {
        nullText: state.settings.nullDisplay,
        onCopy: text => vscode.postMessage({ type: 'copy', text }),
    });

    function firstLine(sql) {
        const line = (sql || '').split('\n').find(l => l.trim()) || '';
        return line.length > 120 ? line.slice(0, 119) + '…' : line;
    }

    function tabById(id) {
        return state.tabs.find(t => t.id === id);
    }

    function renderTabs() {
        const items = [{ id: 'output', title: 'Output' }, ...state.tabs];
        tabsEl.replaceChildren(...items.map(t => {
            const b = el('div', 'tab' + (t.id === state.active ? ' active' : ''), t.title);
            if (t.id === 'output' && state.messages.some(m => m.level === 'error' && m.fresh)) {
                b.classList.add('has-error');
            }
            b.addEventListener('mousedown', e => {
                if (e.button === 0) {
                    activate(t.id);
                }
            });
            return b;
        }));
        cancel.style.display = state.running ? '' : 'none';
    }

    function renderInfo() {
        const t = tabById(state.active);
        if (!t) {
            info.textContent = state.running ? 'Running…' : '';
            return;
        }
        const rows = `${t.rowCount ?? t.rows.length} row${(t.rowCount ?? t.rows.length) === 1 ? '' : 's'}`;
        info.textContent = t.done
            ? `${rows}${t.truncated ? ' (limited; more exist)' : ''} · ${t.ms} ms`
            : `${rows} · running…`;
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
        gridHost.style.display = t ? '' : 'none';
        sqlLine.style.display = t ? '' : 'none';
        empty.style.display = id === 'output' && !state.messages.length ? '' : 'none';
        if (t) {
            sqlLine.replaceChildren();
            const link = el('span', 'link', `line ${t.line + 1}`);
            link.title = 'Show in console';
            link.addEventListener('click', () => vscode.postMessage({ type: 'reveal', line: t.line }));
            sqlLine.append(link, el('span', 'sql', ' ' + firstLine(t.sql)));
            grid.setData(t.columns, t.rows);
        } else {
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
            link.addEventListener('click', () => vscode.postMessage({ type: 'reveal', line: m.line }));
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

    function handle(msg) {
        switch (msg.type) {
            case 'settings':
                state.settings = { ...state.settings, ...msg.settings };
                grid.setNullText(state.settings.nullDisplay);
                break;
            case 'run-start':
                state.tabs = [];
                state.running = true;
                runHadResult = false;
                if (state.active !== 'output') {
                    state.active = 'output';
                }
                activate('output');
                break;
            case 'result-start': {
                const n = state.tabs.length + 1;
                const tables = [...new Set(msg.columns.map(c => c.table).filter(Boolean))];
                const t = {
                    id: msg.resultId,
                    title: tables.length === 1 ? tables[0] : `Result ${n}`,
                    columns: msg.columns,
                    rows: [],
                    rowCount: null,
                    sql: msg.sql,
                    line: msg.line,
                    done: false,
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
            case 'rows': {
                const t = tabById(msg.resultId);
                if (t) {
                    for (const r of msg.rows) {
                        t.rows.push(r);
                    }
                    if (state.active === t.id) {
                        grid.rowsAppended();
                        renderInfo();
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
                for (const e of msg.events) {
                    handle(e);
                }
                if (!msg.events.length) {
                    activate('output');
                }
                break;
        }
    }

    window.addEventListener('message', e => handle(e.data));
    activate('output');
    vscode.postMessage({ type: 'ready' });
})();
