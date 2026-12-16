'use strict';
// Virtual data grid shared by the results panel, the table editor and the import preview. Only the visible rows and
// columns are in the DOM; rows have a fixed height so the scroll position maps straight to a row index, and column
// offsets are kept so the horizontal position maps to a column range.
/* global window, document, requestAnimationFrame */

(function (root) {
    const ROW_HEIGHT = 22;
    const OVERSCAN = 8;
    const MIN_WIDTH = 40;
    const MAX_AUTO_WIDTH = 360;
    const MAX_DISPLAY = 500;
    const WIDTH_SAMPLE = 100; // rows measured for automatic column widths
    const CELL_PADDING = 16; // 2 × 6 px padding, border, a little air
    const SORT_ARROW = 26; // room for the sort arrow in a header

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

    function formatSize(n) {
        if (n < 1024) {
            return `${n} B`;
        }
        if (n < 1024 * 1024) {
            return `${(n / 1024).toFixed(1)} KB`;
        }
        return `${(n / 1024 / 1024).toFixed(1)} MB`;
    }

    const DEFAULT_TEXT = '<default>';

    /** Text shown in a cell; `null` handled by the caller. `{def: true}` is a pending DEFAULT in the table editor. */
    function displayText(v) {
        if (typeof v === 'object' && v.def) {
            return DEFAULT_TEXT;
        }
        if (typeof v === 'object') {
            const kind = v.mime ? v.mime.replace('image/', '').toUpperCase() : 'bytes';
            return `${kind} ${formatSize(v.size)} 0x${v.hex.slice(0, 16)}${v.size > 8 ? '…' : ''}`;
        }
        const s = v.length > MAX_DISPLAY ? v.slice(0, MAX_DISPLAY) + '…' : v;
        return s.replace(/\r?\n/g, '↵').replace(/\t/g, '→');
    }

    /** Value as copied: bytes as hex, everything else as the exact text. */
    function copyText(v, nullText) {
        if (v === null || v === undefined) {
            return nullText;
        }
        if (typeof v === 'object' && v.def) {
            return '';
        }
        if (typeof v === 'object') {
            return '0x' + v.hex + (v.size * 2 > v.hex.length ? '…' : '');
        }
        return v;
    }

    function tsvField(s) {
        return /[\t\n\r"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }

    class Grid {
        /**
         * @param {HTMLElement} host
         * @param {object} opts
         * @param {string} [opts.nullText]
         * @param {(col: number, additive: boolean) => void} [opts.onSort]  sort arrow clicked; no arrows without it
         * @param {(e: KeyboardEvent) => boolean} [opts.onKey]  return true when handled
         * @param {(row: number, col: number) => void} [opts.onOpen]  cell double-clicked
         * @param {(row: number, col: number) => string} [opts.cellClass]  extra classes of a cell
         * @param {(row: number) => string} [opts.rowClass]  extra classes of a row
         * @param {() => void} [opts.onSelect]  the selection or the cells in it may have changed
         */
        constructor(host, opts) {
            this.opts = opts || {};
            this.host = host;
            this.columns = [];
            this.rows = [];
            this.widths = [];
            this.ranges = [];
            this.cursor = null;
            this.scheduled = false;
            this.dragging = false;
            this.lefts = [0]; // lefts[i]: x of column i after the row numbers; lefts[n]: total column width
            this.version = 0; // bumped whenever cells may look different, so render() cannot skip
            this.lastWindow = '';
            this.rowsKey = '';
            this.rowEls = new Map(); // row index -> element currently in the DOM
            this.numWidth = 0;
            this.orderBy = []; // [{index, desc}] shown as arrows in the header
            this.userSized = new Set(); // columns resized by hand
            this.measured = 0; // rows the current widths are based on
            this.editing = null; // { r, c, input, done } while a cell editor is open

            this.scroll = el('div', 'grid-scroll');
            this.scroll.tabIndex = 0;
            this.header = el('div', 'grid-header');
            this.body = el('div', 'grid-body');
            this.scroll.append(this.header, this.body);
            host.replaceChildren(this.scroll);

            this.scroll.addEventListener('scroll', () => this.schedule());
            this.scroll.addEventListener('keydown', e => this.onKey(e));
            this.scroll.addEventListener('mousedown', e => this.onMouseDown(e));
            window.addEventListener('mousemove', e => this.onMouseMove(e));
            window.addEventListener('mouseup', () => {
                this.dragging = false;
            });
            new ResizeObserver(() => this.schedule()).observe(this.scroll);
        }

        setNullText(t) {
            this.opts.nullText = t;
            this.invalidate();
        }

        invalidate() {
            this.version++;
            this.schedule();
        }

        /** Shows columns and rows; `rows` may grow later, followed by `rowsAppended()`. */
        setData(columns, rows) {
            this.finishEdit(false);
            this.columns = columns;
            this.rows = rows;
            this.ranges = [];
            this.cursor = null;
            this.userSized = new Set();
            this.measureWidths();
            this.renderHeader();
            this.scroll.scrollTop = 0;
            this.scroll.scrollLeft = 0;
            this.invalidate();
        }

        /** Sort shown in the header: [{index, desc}], first is the main sort. */
        setSort(orderBy) {
            this.orderBy = orderBy || [];
            this.renderHeader();
            this.invalidate();
        }

        /** Rows were added or removed anywhere: keeps the cursor and selection inside the rows. */
        rowsChanged() {
            const last = this.rows.length - 1;
            if (last < 0) {
                this.cursor = null;
                this.ranges = [];
            } else {
                if (this.cursor && this.cursor.r > last) {
                    this.cursor = { r: last, c: this.cursor.c };
                }
                this.ranges = this.ranges.filter(g => Math.min(g.r1, g.r2) <= last).map(g =>
                    ({ ...g, r1: Math.min(g.r1, last), r2: Math.min(g.r2, last) }));
            }
            this.renderHeader();
            this.invalidate();
        }

        rowsAppended() {
            if (this.measured < Math.min(this.rows.length, WIDTH_SAMPLE)) {
                // the first rows decide the column widths
                this.measureWidths();
                this.renderHeader();
            } else if (this.rowNumberWidth() !== this.numWidth) {
                // 999 -> 1000 rows widens the row numbers; the header has to follow
                this.renderHeader();
            }
            this.invalidate();
        }

        /** Text width in pixels in the grid's font (bold for headers). */
        textWidth(text, bold) {
            if (!this.ctx) {
                this.ctx = document.createElement('canvas').getContext('2d');
            }
            const style = window.getComputedStyle(this.scroll);
            this.ctx.font = `${bold ? '600 ' : ''}${style.fontSize} ${style.fontFamily}`;
            return this.ctx.measureText(text).width;
        }

        /** Widths from the header and the first rows; columns the user resized keep their width. */
        measureWidths() {
            const n = Math.min(this.rows.length, WIDTH_SAMPLE);
            const extra = this.opts.onSort ? SORT_ARROW : 0;
            this.widths = this.columns.map((c, i) => {
                if (this.userSized.has(i) && this.widths[i]) {
                    return this.widths[i];
                }
                let w = this.textWidth(c.name, true) + extra;
                // measuring every cell is slow; the longest texts are the widest in a monospace font
                let longest = '';
                for (let r = 0; r < n; r++) {
                    const v = this.rows[r][i];
                    const t = v === null || v === undefined ? (this.opts.nullText || '') : displayText(v);
                    if (t.length > longest.length) {
                        longest = t;
                    }
                }
                w = Math.max(w, this.textWidth(longest.slice(0, 80), false));
                return Math.ceil(Math.max(MIN_WIDTH, Math.min(MAX_AUTO_WIDTH, w + CELL_PADDING)));
            });
            this.measured = n;
        }

        rowNumberWidth() {
            return String(this.rows.length).length * 8 + 20;
        }

        totalWidth() {
            return this.rowNumberWidth() + this.lefts[this.lefts.length - 1];
        }

        /** First and last (exclusive) column index touching the horizontal range [x, x + width). */
        visibleColumns(x, width) {
            const n = this.columns.length;
            let lo = 0;
            let hi = n;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (this.lefts[mid + 1] <= x) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            let last = lo;
            while (last < n && this.lefts[last] < x + width) {
                last++;
            }
            return [lo, last];
        }

        renderHeader() {
            this.numWidth = this.rowNumberWidth();
            this.lefts = [0];
            for (const w of this.widths) {
                this.lefts.push(this.lefts[this.lefts.length - 1] + w);
            }
            this.version++;
            const row = el('div', 'grid-row grid-header-row');
            row.style.width = this.totalWidth() + 'px';
            const corner = el('div', 'grid-cell grid-rownum grid-corner');
            corner.style.width = this.rowNumberWidth() + 'px';
            corner.title = 'Select all';
            corner.dataset.corner = '1';
            row.append(corner);
            this.columns.forEach((c, i) => {
                const h = el('div', 'grid-cell grid-head' + (c.numeric ? ' num' : ''), c.name);
                h.style.width = this.widths[i] + 'px';
                h.dataset.col = String(i);
                h.title = `${c.name}: ${c.type}${c.table ? `\n${c.schema ? c.schema + '.' : ''}${c.table}` : ''}`;
                if (this.opts.onSort) {
                    const k = this.orderBy.findIndex(s => s.index === i);
                    const s = k >= 0 ? this.orderBy[k] : null;
                    const arrow = el('div', 'grid-sort' + (s ? ' on' : ''),
                        (s ? (s.desc ? '▼' : '▲') : '⇅') + (s && this.orderBy.length > 1 ? String(k + 1) : ''));
                    arrow.title = 'Sort on the server (Ctrl+click: add to the sort)';
                    arrow.dataset.sort = String(i);
                    h.append(arrow);
                    h.classList.add('sortable');
                }
                const grip = el('div', 'grid-resize');
                grip.dataset.resize = String(i);
                h.append(grip);
                row.append(h);
            });
            this.header.replaceChildren(row);
            this.body.style.height = this.rows.length * ROW_HEIGHT + 'px';
            this.body.style.width = this.totalWidth() + 'px';
        }

        schedule() {
            if (!this.scheduled) {
                this.scheduled = true;
                requestAnimationFrame(() => {
                    this.scheduled = false;
                    this.render();
                });
            }
        }

        isSelected(r, c) {
            return this.ranges.some(g => r >= Math.min(g.r1, g.r2) && r <= Math.max(g.r1, g.r2) &&
                c >= Math.min(g.c1, g.c2) && c <= Math.max(g.c1, g.c2));
        }

        render() {
            if (this.opts.onSelect && this.selectionVersion !== this.version) {
                this.selectionVersion = this.version;
                this.opts.onSelect();
            }
            this.body.style.height = this.rows.length * ROW_HEIGHT + 'px';
            const top = Math.max(0, this.scroll.scrollTop);
            const height = this.scroll.clientHeight;
            // rows are cut to blocks of OVERSCAN, so scrolling inside the rendered window needs no new DOM
            const first = Math.max(0, (Math.floor(top / ROW_HEIGHT / OVERSCAN) - 1) * OVERSCAN);
            const last = Math.min(this.rows.length, (Math.ceil((top + height) / ROW_HEIGHT / OVERSCAN) + 1) * OVERSCAN);
            const left = Math.max(0, this.scroll.scrollLeft);
            const [c0, c1] = this.visibleColumns(Math.max(0, left - 200), this.scroll.clientWidth + 400);
            const win = `${first},${last},${c0},${c1},${this.version}`;
            if (win === this.lastWindow) {
                return;
            }
            this.lastWindow = win;
            // Rows still in view are kept as they are; only a new column window or a change of content (selection,
            // widths, data) rebuilds them all. Wheel scrolling then adds and removes a few rows at the edges.
            const key = `${c0},${c1},${this.version}`;
            if (key !== this.rowsKey) {
                this.rowsKey = key;
                this.rowEls = new Map();
                this.body.replaceChildren();
            }
            for (const [r, row] of this.rowEls) {
                if (r < first || r >= last) {
                    row.remove();
                    this.rowEls.delete(r);
                }
            }
            const ctx = {
                c0, c1,
                nullText: this.opts.nullText || '',
                rnw: this.rowNumberWidth() + 'px',
                total: this.totalWidth() + 'px',
                pad: this.lefts[c0] + 'px',
            };
            const add = document.createDocumentFragment();
            for (let r = first; r < last; r++) {
                if (!this.rowEls.has(r)) {
                    const row = this.renderRow(r, ctx);
                    this.rowEls.set(r, row);
                    add.append(row);
                }
            }
            this.body.append(add);
        }

        renderRow(r, ctx) {
            const data = this.rows[r];
            const row = el('div', 'grid-row' + (this.opts.rowClass ? ' ' + this.opts.rowClass(r) : ''));
            row.style.top = r * ROW_HEIGHT + 'px';
            row.style.width = ctx.total;
            const num = el('div', 'grid-cell grid-rownum', String(r + 1));
            num.style.width = ctx.rnw;
            num.dataset.row = String(r);
            row.append(num);
            if (ctx.c0 > 0) {
                const spacer = el('div', 'grid-spacer');
                spacer.style.width = ctx.pad;
                row.append(spacer);
            }
            for (let c = ctx.c0; c < ctx.c1; c++) {
                const v = data[c];
                let cls = 'grid-cell';
                let text;
                if (v === null || v === undefined) {
                    cls += ' null';
                    text = ctx.nullText;
                } else if (typeof v === 'object' && v.def) {
                    cls += ' null';
                    text = DEFAULT_TEXT;
                } else {
                    text = displayText(v);
                    if (typeof v === 'object') {
                        cls += ' bin';
                    } else if (this.columns[c].numeric) {
                        cls += ' num';
                    }
                }
                if (this.isSelected(r, c)) {
                    cls += ' sel';
                }
                if (this.cursor && this.cursor.r === r && this.cursor.c === c) {
                    cls += ' cur';
                }
                if (this.opts.cellClass) {
                    const extra = this.opts.cellClass(r, c);
                    if (extra) {
                        cls += ' ' + extra;
                    }
                }
                const cell = el('div', cls, text);
                cell.style.width = this.widths[c] + 'px';
                cell.dataset.row = String(r);
                cell.dataset.col = String(c);
                row.append(cell);
            }
            return row;
        }

        // ------------------------------------------------------------ selection

        hit(target) {
            const t = target.closest
                ? target.closest('[data-row], [data-col], [data-corner], [data-resize], [data-sort]')
                : null;
            if (!t) {
                return null;
            }
            return {
                sort: t.dataset.sort !== undefined ? Number(t.dataset.sort) : null,
                row: t.dataset.row !== undefined ? Number(t.dataset.row) : null,
                col: t.dataset.col !== undefined ? Number(t.dataset.col) : null,
                corner: Boolean(t.dataset.corner),
                resize: t.dataset.resize !== undefined ? Number(t.dataset.resize) : null,
            };
        }

        onMouseDown(e) {
            const h = this.hit(e.target);
            if (!h) {
                return;
            }
            if (e.button === 2) {
                // right-click outside the selection selects that cell first, so the context menu acts on it
                if (h.row !== null && h.col !== null && !this.isSelected(h.row, h.col)) {
                    this.select(h.row, h.col);
                }
                this.scroll.focus();
                return;
            }
            if (e.button !== 0) {
                return;
            }
            if (h.sort !== null) {
                e.preventDefault();
                this.opts.onSort(h.sort, e.ctrlKey || e.metaKey);
                return;
            }
            if (h.resize !== null) {
                e.preventDefault();
                this.resizing = { col: h.resize, x: e.clientX, w: this.widths[h.resize] };
                return;
            }
            // the first click redraws the rows, so a dblclick event would never fire on the same element
            if (e.detail === 2 && h.row !== null && h.col !== null && this.opts.onOpen) {
                e.preventDefault();
                this.opts.onOpen(h.row, h.col);
                return;
            }
            const lastRow = this.rows.length - 1;
            const lastCol = this.columns.length - 1;
            let range;
            if (h.corner) {
                this.selectAll();
                return;
            } else if (h.row !== null && h.col !== null) {
                range = { r1: h.row, c1: h.col, r2: h.row, c2: h.col };
                this.cursor = { r: h.row, c: h.col };
            } else if (h.row !== null) {
                range = { r1: h.row, c1: 0, r2: h.row, c2: lastCol, wholeRow: true };
                this.cursor = { r: h.row, c: 0 };
            } else if (h.col !== null) {
                range = { r1: 0, c1: h.col, r2: lastRow, c2: h.col, wholeCol: true };
                this.cursor = { r: 0, c: h.col };
            } else {
                return;
            }
            e.preventDefault();
            this.scroll.focus();
            if (e.shiftKey && this.ranges.length) {
                const g = this.ranges[this.ranges.length - 1];
                g.r2 = range.wholeCol ? lastRow : range.r1;
                g.c2 = range.wholeRow ? lastCol : range.c1;
            } else if (e.ctrlKey || e.metaKey) {
                this.ranges.push(range);
            } else {
                this.ranges = [range];
            }
            this.dragging = !range.wholeCol && !range.wholeRow;
            this.invalidate();
        }

        onMouseMove(e) {
            if (this.resizing) {
                const w = Math.max(MIN_WIDTH, this.resizing.w + e.clientX - this.resizing.x);
                this.widths[this.resizing.col] = w;
                this.userSized.add(this.resizing.col);
                this.renderHeader();
                this.invalidate();
                if (!(e.buttons & 1)) {
                    this.resizing = null;
                }
                return;
            }
            if (!this.dragging || !(e.buttons & 1)) {
                this.dragging = false;
                return;
            }
            const h = this.hit(e.target);
            if (h && h.row !== null && h.col !== null && this.ranges.length) {
                const g = this.ranges[this.ranges.length - 1];
                if (g.r2 !== h.row || g.c2 !== h.col) {
                    g.r2 = h.row;
                    g.c2 = h.col;
                    this.invalidate();
                }
            }
        }

        selectAll() {
            if (!this.rows.length || !this.columns.length) {
                return;
            }
            this.ranges = [{ r1: 0, c1: 0, r2: this.rows.length - 1, c2: this.columns.length - 1 }];
            this.invalidate();
        }

        onKey(e) {
            if (this.opts.onKey && this.opts.onKey(e)) {
                e.preventDefault();
                return;
            }
            const mod = e.ctrlKey || e.metaKey;
            // Ctrl+C is left to the browser: its native copy event fills the clipboard (see results.js)
            if (mod && e.key.toLowerCase() === 'a') {
                e.preventDefault();
                this.selectAll();
                return;
            }
            const page = Math.max(1, Math.floor(this.scroll.clientHeight / ROW_HEIGHT) - 2);
            const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
                PageUp: [-page, 0], PageDown: [page, 0], Home: [0, -1e9], End: [0, 1e9] };
            const m = moves[e.key];
            if (!m || !this.rows.length) {
                return;
            }
            e.preventDefault();
            const cur = this.cursor || { r: 0, c: 0 };
            const dr = mod && (e.key === 'Home' || e.key === 'End') ? (e.key === 'Home' ? -1e9 : 1e9) : m[0];
            const r = Math.max(0, Math.min(this.rows.length - 1, cur.r + dr));
            const c = Math.max(0, Math.min(this.columns.length - 1, cur.c + m[1]));
            if (e.shiftKey && this.ranges.length) {
                const g = this.ranges[this.ranges.length - 1];
                g.r2 = r;
                g.c2 = c;
            } else {
                this.ranges = [{ r1: r, c1: c, r2: r, c2: c }];
            }
            this.cursor = { r, c };
            this.ensureVisible(r, c);
            this.invalidate();
        }

        ensureVisible(r, c) {
            const top = r * ROW_HEIGHT;
            const viewTop = this.scroll.scrollTop;
            const viewHeight = this.scroll.clientHeight - ROW_HEIGHT; // header
            if (top < viewTop) {
                this.scroll.scrollTop = top;
            } else if (top + ROW_HEIGHT > viewTop + viewHeight) {
                this.scroll.scrollTop = top + ROW_HEIGHT - viewHeight;
            }
            let left = this.rowNumberWidth();
            for (let i = 0; i < c; i++) {
                left += this.widths[i];
            }
            const right = left + this.widths[c];
            if (left - this.rowNumberWidth() < this.scroll.scrollLeft) {
                this.scroll.scrollLeft = left - this.rowNumberWidth();
            } else if (right > this.scroll.scrollLeft + this.scroll.clientWidth) {
                this.scroll.scrollLeft = right - this.scroll.clientWidth;
            }
        }

        /** Selected row and column indexes (union of rows × union of columns), sorted; null without a selection. */
        selection() {
            if (!this.ranges.length) {
                return null;
            }
            const rows = new Set();
            const cols = new Set();
            for (const g of this.ranges) {
                for (let r = Math.min(g.r1, g.r2); r <= Math.max(g.r1, g.r2); r++) {
                    rows.add(r);
                }
                for (let c = Math.min(g.c1, g.c2); c <= Math.max(g.c1, g.c2); c++) {
                    cols.add(c);
                }
            }
            return { rows: [...rows].sort((a, b) => a - b), cols: [...cols].sort((a, b) => a - b) };
        }

        /**
         * Values of the selected cells and whether their columns are numeric, for the sums under the grid; null
         * without a selection, `{ total }` alone when more than `max` cells are selected.
         */
        selectedValues(max) {
            const s = this.selection();
            if (!s) {
                return null;
            }
            const total = s.rows.length * s.cols.length;
            if (total > max) {
                return { total };
            }
            const cells = [];
            const numeric = [];
            for (const r of s.rows) {
                const row = this.rows[r];
                for (const c of s.cols) {
                    if (row && this.isSelected(r, c)) {
                        cells.push(row[c]);
                        numeric.push(Boolean(this.columns[c] && this.columns[c].numeric));
                    }
                }
            }
            return { total: cells.length, cells, numeric };
        }

        /** Selected cells as TSV, header-less. */
        selectionTsv() {
            const s = this.selection();
            if (!s) {
                return null;
            }
            return s.rows.map(r => s.cols.map(c => tsvField(copyText(this.rows[r][c], ''))).join('\t')).join('\n');
        }

        /** Moves the cursor (and the selection) to a cell and scrolls it into view. */
        select(r, c) {
            if (!this.rows.length || !this.columns.length) {
                return;
            }
            r = Math.max(0, Math.min(this.rows.length - 1, r));
            c = Math.max(0, Math.min(this.columns.length - 1, c));
            this.cursor = { r, c };
            this.ranges = [{ r1: r, c1: c, r2: r, c2: c }];
            this.ensureVisible(r, c);
            this.invalidate();
        }

        focus() {
            this.scroll.focus();
        }

        // ------------------------------------------------------------ cell editor

        /**
         * Opens an editor over a cell. `done(text, how)` is called when it closes with a value; `how` is 'enter',
         * 'tab', 'shift-tab', 'blur' or 'submit' (Ctrl+Enter). Escape closes it without a value. Shift+Enter adds a
         * line break.
         */
        startEdit(r, c, text, done) {
            this.finishEdit(false);
            this.select(r, c);
            const input = el('textarea', 'grid-editor');
            input.value = text;
            input.spellcheck = false;
            input.rows = 1;
            const top = this.header.offsetHeight + r * ROW_HEIGHT;
            input.style.top = top + 'px';
            input.style.left = this.rowNumberWidth() + this.lefts[c] + 'px';
            input.style.width = Math.max(this.widths[c], 120) + 'px';
            const fit = () => {
                const lines = Math.min(8, input.value.split('\n').length);
                input.style.height = lines * ROW_HEIGHT + 'px';
            };
            fit();
            input.addEventListener('input', fit);
            input.addEventListener('keydown', e => {
                e.stopPropagation();
                const mod = e.ctrlKey || e.metaKey;
                if (e.key === 'Escape') {
                    e.preventDefault();
                    this.finishEdit(false);
                } else if (e.key === 'Enter' && mod) {
                    e.preventDefault();
                    this.finishEdit(true, 'submit');
                } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                    e.preventDefault();
                    this.finishEdit(true, 'enter');
                } else if (e.key === 'Tab') {
                    e.preventDefault();
                    this.finishEdit(true, e.shiftKey ? 'shift-tab' : 'tab');
                }
            });
            input.addEventListener('mousedown', e => e.stopPropagation());
            input.addEventListener('blur', () => this.finishEdit(true, 'blur'));
            this.editing = { r, c, input, done };
            this.scroll.append(input);
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
        }

        /** Closes the cell editor, handing its text on when `commit` is true. */
        finishEdit(commit, how) {
            const e = this.editing;
            if (!e) {
                return;
            }
            this.editing = null;
            const text = e.input.value;
            e.input.remove();
            if (how !== 'blur') {
                this.scroll.focus();
            }
            if (commit) {
                e.done(text, how);
            }
        }
    }

    Grid.displayText = displayText;
    Grid.copyText = copyText;
    root.DbGrid = Grid;
})(typeof window !== 'undefined' ? window : globalThis);
