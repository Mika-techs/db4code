'use strict';
// Import CSV webview: file format, column mapping and a preview of the first rows as the table will get them.
/* global acquireVsCodeApi, document, window, DbGrid */

(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const state = { columns: [], rows: [], format: null, mapping: [], running: false, readOnly: false };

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

    function select(options, value, onChange) {
        const s = el('select');
        for (const [v, label] of options) {
            const o = el('option', '', label);
            o.value = v;
            s.append(o);
        }
        s.value = value;
        s.addEventListener('change', () => onChange(s.value));
        return s;
    }

    function labeled(label, control) {
        const l = el('label', 'field');
        l.append(el('span', 'field-label', label), control);
        return l;
    }

    const title = el('div', 'title');
    const formatBar = el('div', 'bar');
    const mappingBox = el('div', 'mapping');
    const optionsBar = el('div', 'bar');
    const previewTitle = el('div', 'section', 'Preview (first 20 rows)');
    const gridHost = el('div', 'grid-host');
    const footer = el('div', 'bar footer');
    const status = el('div', 'status');
    const errors = el('pre', 'errors');
    app.append(title, formatBar, mappingBox, optionsBar, previewTitle, gridHost, footer, errors);
    const grid = new DbGrid(gridHost, { nullText: '<null>' });

    const importBtn = el('button', '', 'Import');
    importBtn.addEventListener('click', () => start());
    const cancelBtn = el('button', 'secondary', 'Cancel');
    cancelBtn.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
    footer.append(importBtn, cancelBtn, status);

    const emptyNull = el('input');
    emptyNull.type = 'checkbox';
    emptyNull.checked = true;
    emptyNull.addEventListener('change', () => renderPreview());
    const batch = el('input', 'num');
    batch.type = 'number';
    batch.min = '1';
    batch.value = '500';
    let onError = 'stop';

    function csvRows() {
        return state.format.header ? state.rows.slice(1) : state.rows;
    }

    function csvNames() {
        const width = Math.max(0, ...state.rows.map(r => r.length));
        const head = state.format.header ? state.rows[0] || [] : [];
        return Array.from({ length: width }, (_, i) => `${i + 1}: ${head[i] !== undefined ? head[i] : 'column ' +
            (i + 1)}`);
    }

    /** Matches table columns to CSV fields by header name, else by position. */
    function guessMapping() {
        const head = state.format.header ? (state.rows[0] || []).map(h => h.trim().toLowerCase()) : null;
        let pos = 0;
        state.mapping = state.columns.map(c => {
            if (c.autoIncrement || c.generated) {
                return -1;
            }
            if (head) {
                return head.indexOf(c.name.toLowerCase());
            }
            const width = Math.max(0, ...state.rows.map(r => r.length));
            return pos < width ? pos++ : -1;
        });
    }

    function renderFormat() {
        const f = state.format;
        const header = el('input');
        header.type = 'checkbox';
        header.checked = f.header;
        header.addEventListener('change', () => {
            f.header = header.checked;
            guessMapping();
            renderAll();
        });
        formatBar.replaceChildren(
            labeled('Separator', select([[',', 'Comma ,'], [';', 'Semicolon ;'], ['\t', 'Tab'], ['|', 'Pipe |']],
                f.separator, v => reparse({ separator: v }))),
            labeled('Encoding', select([['utf8', 'UTF-8'], ['latin1', 'ISO-8859-1']], f.encoding,
                v => reparse({ encoding: v }))),
            labeled('First row is a header', header),
        );
    }

    function reparse(change) {
        Object.assign(state.format, change);
        vscode.postMessage({ type: 'format', format: state.format });
    }

    function renderMapping() {
        const names = csvNames();
        const t = el('table', 'map-table');
        const head = el('tr');
        for (const h of ['Table column', 'Type', 'CSV field']) {
            head.append(el('th', '', h));
        }
        t.append(head);
        state.columns.forEach((c, i) => {
            const tr = el('tr');
            const note = c.autoIncrement ? ' (auto increment)' : c.generated ? ' (generated)' : '';
            tr.append(el('td', '', c.name + note), el('td', 'type', c.type));
            const td = el('td');
            const options = [['-1', '(not imported)'], ...names.map((n, k) => [String(k), n])];
            td.append(select(options, String(state.mapping[i]), v => {
                state.mapping[i] = Number(v);
                renderPreview();
            }));
            tr.append(td);
            t.append(tr);
        });
        mappingBox.replaceChildren(t);
    }

    function renderOptions() {
        optionsBar.replaceChildren(
            labeled('Empty fields as NULL', emptyNull),
            labeled('Rows per INSERT', batch),
            labeled('On errors', select([['stop', 'Stop at the first failing row'],
                ['skip', 'Skip failing rows and go on']], onError, v => {
                onError = v;
            })),
        );
    }

    function mapped() {
        return state.columns.map((c, i) => ({ column: c.name, index: state.mapping[i], c }))
            .filter(m => m.index >= 0);
    }

    function renderPreview() {
        const m = mapped();
        const rows = csvRows().slice(0, 20).map(r => m.map(x => {
            const v = r[x.index];
            return v === undefined || (emptyNull.checked && v === '') ? null : v;
        }));
        grid.setData(m.map(x => ({ name: x.column, type: x.c.type })), rows);
        importBtn.disabled = state.running || state.readOnly || !m.length;
        status.textContent = state.readOnly ? 'Read-only connection: importing is not possible.'
            : `${m.length} of ${state.columns.length} columns mapped`;
    }

    function renderAll() {
        renderFormat();
        renderMapping();
        renderOptions();
        renderPreview();
    }

    function start() {
        errors.textContent = '';
        vscode.postMessage({
            type: 'import',
            format: state.format,
            mapping: mapped().map(m => ({ column: m.column, index: m.index })),
            emptyAsNull: emptyNull.checked,
            batchSize: Number(batch.value) || 500,
            onError,
        });
    }

    window.addEventListener('message', e => {
        const msg = e.data;
        if (msg.type === 'init') {
            state.columns = msg.columns;
            state.rows = msg.rows;
            state.format = msg.format;
            state.readOnly = msg.readOnly;
            title.textContent = `Import ${msg.file} into ${msg.table}`;
            guessMapping();
            renderAll();
        } else if (msg.type === 'preview') {
            state.rows = msg.rows;
            guessMapping();
            renderAll();
        } else if (msg.type === 'running') {
            state.running = msg.running;
            cancelBtn.style.display = msg.running ? '' : 'none';
            renderPreview();
        } else if (msg.type === 'progress') {
            status.textContent = `${msg.inserted} rows imported` + (msg.failed ? `, ${msg.failed} failed` : '') +
                ` (${Math.floor(msg.bytes / Math.max(1, msg.total) * 100)} %)`;
        } else if (msg.type === 'done') {
            status.textContent = `${msg.inserted} of ${msg.rows} rows imported in ${(msg.ms / 1000).toFixed(1)} s` +
                (msg.failed ? `, ${msg.failed} failed` : '') + (msg.stopped ? ', stopped at the first error' : '') +
                (msg.cancelled ? ', cancelled' : '') + '.';
            errors.textContent = msg.errors.map(x => `Line ${x.line}: ${x.message}`).join('\n');
        } else if (msg.type === 'error') {
            errors.textContent = msg.text;
        }
    });
    cancelBtn.style.display = 'none';
    vscode.postMessage({ type: 'ready' });
})();
