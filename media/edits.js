'use strict';
// Pending changes over a grid, shared by the table editor and editable console results: rows with their original and
// current values, cell editing, NULL / DEFAULT, new, cloned and deleted rows, paste, and the submit preview dialog.
// The host turns `changes()` into statements; this file never builds SQL.
/* global window, document */

(function (root) {
    const DEF = Object.freeze({ def: true }); // pending DEFAULT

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

    function sameCell(a, b) {
        if (a === b) {
            return true;
        }
        if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
            return false;
        }
        return Boolean(a.def) === Boolean(b.def) && a.ref === b.ref && a.hex === b.hex && a.size === b.size;
    }

    function bitsText(cell) {
        const hex = cell && cell.hex ? cell.hex : '0';
        return "b'" + BigInt('0x' + hex).toString(2) + "'";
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

    /** "2 updated, 1 new, 1 deleted" */
    function summary(list) {
        const n = { update: 0, insert: 0, delete: 0 };
        for (const c of list) {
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
        return parts.join(', ');
    }

    /**
     * The submit preview: every statement with its values written in, Submit / Copy SQL / Cancel. `Ctrl+Enter`
     * submits, Escape cancels. Production connections focus Cancel.
     * @param {HTMLElement} overlay
     * @param {{count: number, title: string, summary: string, production: boolean, connection: string,
     *     text: string}} msg
     * @param {{submit: () => void, copy: () => void, cancel: () => void}} on
     */
    function showPreview(overlay, msg, on) {
        const dialog = el('div', 'dialog');
        dialog.tabIndex = -1;
        const n = msg.count;
        dialog.append(el('div', 'dialog-title',
            `Submit ${n} statement${n === 1 ? '' : 's'} to ${msg.title} (${msg.summary})?`));
        if (msg.production) {
            dialog.append(el('div', 'dialog-warn', `"${msg.connection}" is a production connection.`));
        }
        dialog.append(el('pre', 'preview-sql', msg.text), el('div', 'dialog-note',
            'The statements run in one transaction, with the values as parameters (written in above only for ' +
            'reading). If a row is not found, everything is rolled back.'));
        const buttons = el('div', 'dialog-buttons');
        const ok = el('button', '', 'Submit');
        ok.title = 'Ctrl+Enter';
        const copy = el('button', 'secondary', 'Copy SQL');
        const cancel = el('button', 'secondary', 'Cancel');
        cancel.title = 'Escape';
        ok.addEventListener('click', () => on.submit());
        copy.addEventListener('click', () => on.copy());
        cancel.addEventListener('click', () => on.cancel());
        buttons.append(ok, copy, cancel);
        dialog.append(buttons);
        dialog.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.key === 'Escape') {
                e.preventDefault();
                on.cancel();
            } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                on.submit();
            }
        });
        overlay.replaceChildren(dialog);
        overlay.style.display = '';
        (msg.production ? cancel : ok).focus();
    }

    function hidePreview(overlay) {
        overlay.style.display = 'none';
        overlay.replaceChildren();
    }

    /**
     * Rows with pending changes over one grid.
     *
     * `cols[i]` describes grid column i for editing, or is null for a column that cannot be written (a computed
     * column of a console result): `{ source, editKind, autoIncrement, … }`, where `source` is the table column it
     * writes. Changes name columns by `source`; key values come from the key columns' original values.
     */
    class Editor {
        /**
         * @param {object} grid  a DbGrid
         * @param {object} hooks
         * @param {(structure: boolean) => void} hooks.changed  after any change; `structure`: rows were added or removed
         * @param {(text: string) => void} hooks.notice
         * @param {(r: number, c: number) => void} hooks.openValue
         * @param {() => void} hooks.submit
         */
        constructor(grid, hooks) {
            this.grid = grid;
            this.hooks = hooks;
            this.rows = []; // { id, orig: array|null (null: new row), cur: array, deleted: boolean, changed: Set<col> }
            this.view = []; // the grid's rows: rows[i].cur
            this.cols = [];
            this.width = 0;
            this.keyCols = [];
            this.editable = false;
            this.reason = '';
            this.invalid = new Map(); // row id -> Set of column indexes with a problem
            this.nextId = 1;
        }

        /** @param {{cols: Array<object|null>, keyCols: string[], editable: boolean, reason?: string}} c */
        configure(c) {
            this.cols = c.cols;
            this.width = c.cols.length;
            this.keyCols = c.keyCols || [];
            this.editable = Boolean(c.editable);
            this.reason = c.reason || '';
        }

        clear() {
            this.rows = [];
            this.invalid.clear();
            this.sync();
        }

        sync() {
            this.view.length = 0;
            for (const row of this.rows) {
                this.view.push(row.cur);
            }
        }

        /** Rows loaded from the server go before the new rows; returns true when they were simply appended. */
        append(arrays) {
            const add = arrays.map(cur => ({ id: this.nextId++, orig: cur, cur: cur.slice(), deleted: false,
                changed: new Set() }));
            const firstNew = this.rows.findIndex(r => !r.orig);
            if (firstNew < 0) {
                this.rows.push(...add);
            } else {
                this.rows.splice(firstNew, 0, ...add);
            }
            this.sync();
            return firstNew < 0;
        }

        rowById(id) {
            return this.rows.find(r => r.id === id) || null;
        }

        colIndex(source) {
            return this.cols.findIndex(c => c && c.source === source);
        }

        canEdit(c) {
            const col = this.cols[c];
            return this.editable && Boolean(col) && col.editKind !== 'none';
        }

        /** Pending changes in the form the host plans statements from. */
        changes() {
            const out = [];
            this.rows.forEach((row, i) => {
                const base = { rowId: row.id, row: i + 1 };
                if (!row.orig) {
                    if (!row.deleted) {
                        const values = {};
                        this.cols.forEach((col, c) => {
                            if (col && col.editKind !== 'none') {
                                values[col.source] = row.cur[c];
                            }
                        });
                        out.push({ ...base, kind: 'insert', values });
                    }
                    return;
                }
                const key = {};
                for (const name of this.keyCols) {
                    key[name] = row.orig[this.colIndex(name)];
                }
                if (row.deleted) {
                    out.push({ ...base, kind: 'delete', key });
                } else if (row.changed.size) {
                    const values = {};
                    for (const c of row.changed) {
                        values[this.cols[c].source] = row.cur[c];
                    }
                    out.push({ ...base, kind: 'update', key, values });
                }
            });
            return out;
        }

        count() {
            return this.changes().length;
        }

        setCell(row, c, value) {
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
            const bad = this.invalid.get(row.id);
            if (bad) {
                bad.delete(c);
            }
        }

        selectedRows() {
            const sel = this.grid.selection();
            if (sel) {
                return sel.rows.map(r => this.rows[r]).filter(Boolean);
            }
            return this.grid.cursor && this.rows[this.grid.cursor.r] ? [this.rows[this.grid.cursor.r]] : [];
        }

        needEditable() {
            if (!this.editable) {
                this.hooks.notice(this.reason || 'This data cannot be edited.');
                return false;
            }
            return true;
        }

        firstEditableCol() {
            const c = this.cols.findIndex(col => col && col.editKind !== 'none' && !col.autoIncrement);
            return c >= 0 ? c : 0;
        }

        addRow() {
            if (!this.needEditable()) {
                return;
            }
            this.rows.push({ id: this.nextId++, orig: null, cur: this.cols.map(() => DEF), deleted: false,
                changed: new Set() });
            this.hooks.changed(true);
            this.grid.select(this.rows.length - 1, this.firstEditableCol());
            this.grid.focus();
        }

        cloneRow() {
            if (!this.needEditable()) {
                return;
            }
            const sources = this.selectedRows();
            if (!sources.length) {
                return;
            }
            for (const src of sources) {
                const cur = src.cur.map((v, c) => {
                    const col = this.cols[c];
                    return !col || col.autoIncrement || col.editKind === 'none' ? DEF : v;
                });
                this.rows.push({ id: this.nextId++, orig: null, cur, deleted: false, changed: new Set() });
            }
            this.hooks.changed(true);
            this.grid.select(this.rows.length - 1, this.firstEditableCol());
            this.grid.focus();
        }

        deleteRows() {
            if (!this.needEditable()) {
                return;
            }
            const rows = this.selectedRows();
            if (!rows.length) {
                return;
            }
            // a second Delete on rows that are all marked already takes the mark away
            const undo = rows.every(r => r.deleted || !r.orig) && rows.some(r => r.deleted);
            for (const row of rows) {
                if (!row.orig) {
                    this.rows.splice(this.rows.indexOf(row), 1);
                } else {
                    row.deleted = !undo;
                }
            }
            this.hooks.changed(true);
        }

        setSelected(value) {
            if (!this.needEditable()) {
                return;
            }
            const sel = this.grid.selection();
            if (!sel) {
                return;
            }
            for (const r of sel.rows) {
                const row = this.rows[r];
                for (const c of sel.cols) {
                    if (row && this.canEdit(c)) {
                        this.setCell(row, c, value);
                    }
                }
            }
            this.hooks.changed(false);
        }

        revertSelected() {
            const sel = this.grid.selection();
            if (!sel) {
                return;
            }
            const rows = sel.rows.map(r => this.rows[r]).filter(Boolean);
            for (const row of rows) {
                if (!row.orig) {
                    this.rows.splice(this.rows.indexOf(row), 1);
                    continue;
                }
                row.deleted = false;
                for (const c of sel.cols) {
                    row.cur[c] = row.orig[c];
                    row.changed.delete(c);
                }
                if (!row.changed.size) {
                    this.invalid.delete(row.id);
                }
            }
            this.hooks.changed(true);
        }

        revertAll() {
            this.rows = this.rows.filter(r => r.orig);
            for (const row of this.rows) {
                row.cur = row.orig.slice();
                row.deleted = false;
                row.changed.clear();
            }
            this.invalid.clear();
            this.hooks.changed(true);
        }

        /** Marks the cells the host found problems in; returns the first problem. */
        markInvalid(errors) {
            this.invalid.clear();
            for (const err of errors) {
                const c = err.column ? this.colIndex(err.column) : -1;
                if (!this.invalid.has(err.rowId)) {
                    this.invalid.set(err.rowId, new Set());
                }
                if (c >= 0) {
                    this.invalid.get(err.rowId).add(c);
                }
            }
            const first = errors[0];
            const r = this.rows.findIndex(x => x.id === first.rowId);
            if (r >= 0) {
                this.grid.select(r, Math.max(0, first.column ? this.colIndex(first.column) : 0));
            }
            this.grid.invalidate();
            return first;
        }

        selectRow(rowId) {
            const r = rowId != null ? this.rows.findIndex(x => x.id === rowId) : -1;
            if (r >= 0) {
                this.grid.select(r, this.grid.cursor ? this.grid.cursor.c : 0);
            }
        }

        rowClass(r) {
            const row = this.rows[r];
            return !row ? '' : row.deleted ? 'row-deleted' : !row.orig ? 'row-new' : '';
        }

        cellClass(r, c) {
            const row = this.rows[r];
            if (!row) {
                return '';
            }
            const bad = this.invalid.get(row.id);
            return (row.changed.has(c) ? 'changed' : '') + (bad && bad.has(c) ? ' invalid' : '');
        }

        /** Opens the cell editor; `initial` replaces the value (typing into a cell). */
        editCell(r, c, initial) {
            const row = this.rows[r];
            const col = this.cols[c];
            if (!row || c < 0 || c >= this.width) {
                return;
            }
            if (!this.editable || row.deleted) {
                this.hooks.openValue(r, c);
                return;
            }
            if (!col || col.editKind === 'none') {
                this.hooks.notice(col ? `${col.source} is a generated column and cannot be edited.`
                    : 'This column is computed by the query and cannot be edited.');
                return;
            }
            if (col.editKind === 'bytes') {
                this.hooks.openValue(r, c); // offers Load from File… where the host can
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
            this.grid.startEdit(r, c, text, (value, how) => {
                const unchanged = initial === undefined && typeof v === 'string' && value === v;
                if (!unchanged) {
                    this.setCell(row, c, value);
                    this.hooks.changed(false);
                }
                const rr = this.rows.indexOf(row);
                if (how === 'tab' || how === 'shift-tab') {
                    this.grid.select(rr, c + (how === 'tab' ? 1 : -1));
                } else if (how === 'submit') {
                    this.hooks.submit();
                }
            });
        }

        /** Editing keys as in IntelliJ (decision 26); true when handled. */
        onKey(e) {
            const mod = e.ctrlKey || e.metaKey;
            const cur = this.grid.cursor;
            if (e.key === 'Enter' && mod) {
                this.hooks.submit();
                return true;
            }
            if (e.key === 'Enter' && e.shiftKey) {
                if (cur) {
                    this.hooks.openValue(cur.r, cur.c);
                }
                return true;
            }
            if ((e.key === 'F2' || e.key === 'Enter') && cur) {
                this.editCell(cur.r, cur.c);
                return true;
            }
            if (e.key === 'Delete' && !mod && !e.altKey) {
                this.deleteRows();
                return true;
            }
            if (e.key === 'Insert' && e.altKey) {
                this.addRow();
                return true;
            }
            if (mod && e.altKey) {
                // e.code: with Alt held, e.key may be a different character on some layouts
                const actions = {
                    KeyN: () => this.setSelected(null),
                    KeyD: () => this.setSelected(DEF),
                    KeyZ: () => this.revertSelected(),
                };
                if (actions[e.code]) {
                    actions[e.code]();
                    return true;
                }
                return false;
            }
            if (mod && e.code === 'KeyD') {
                this.cloneRow();
                return true;
            }
            if (e.key.length === 1 && !mod && !e.altKey && cur && this.editable) {
                this.editCell(cur.r, cur.c, e.key);
                return true;
            }
            return false;
        }

        /** Pasted TSV fills cells from the cursor; one value fills the whole selection. */
        paste(text) {
            if (!text || !this.grid.cursor || !this.needEditable()) {
                return;
            }
            const block = parseTsv(text);
            const sel = this.grid.selection();
            const put = (r, c, value) => {
                const row = this.rows[r];
                if (row && this.canEdit(c) && this.cols[c].editKind !== 'bytes') {
                    this.setCell(row, c, value);
                }
            };
            if (block.length === 1 && block[0].length === 1 && sel) {
                for (const r of sel.rows) {
                    for (const c of sel.cols) {
                        put(r, c, block[0][0]);
                    }
                }
            } else {
                const { r, c } = this.grid.cursor;
                block.forEach((line, i) => line.forEach((v, j) => put(r + i, c + j, v)));
            }
            this.hooks.changed(false);
        }

        /** Context menu and command actions; true when handled. */
        menu(action) {
            const cur = this.grid.cursor;
            const actions = {
                addRow: () => this.addRow(),
                cloneRow: () => this.cloneRow(),
                deleteRows: () => this.deleteRows(),
                revertSelected: () => this.revertSelected(),
                setNull: () => this.setSelected(null),
                setDefault: () => this.setSelected(DEF),
                editCell: () => cur && this.editCell(cur.r, cur.c),
                submit: () => this.hooks.submit(),
            };
            if (!actions[action]) {
                return false;
            }
            actions[action]();
            return true;
        }
    }

    root.DbEdits = { Editor, DEF, nextSort, parseTsv, summary, bitsText, showPreview, hidePreview };
})(typeof window !== 'undefined' ? window : globalThis);
