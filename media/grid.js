'use strict';
// Virtual data grid shared by the results panel, the table editor and the import preview. Only the visible rows are
// in the DOM; rows have a fixed height so the scroll position maps straight to a row index.
/* global window, document, requestAnimationFrame */

(function (root) {
    const ROW_HEIGHT = 22;
    const OVERSCAN = 8;
    const MIN_WIDTH = 40;
    const MAX_AUTO_WIDTH = 360;
    const MAX_DISPLAY = 500;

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

    /** Text shown in a cell; `null` handled by the caller. */
    function displayText(v) {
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
         * @param {{nullText?: string, onCopy?: (text: string) => void}} opts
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
            this.schedule();
        }

        /** Shows columns and rows; `rows` may grow later, followed by `rowsAppended()`. */
        setData(columns, rows) {
            this.columns = columns;
            this.rows = rows;
            this.ranges = [];
            this.cursor = null;
            this.widths = columns.map((c, i) => this.autoWidth(i));
            this.renderHeader();
            this.scroll.scrollTop = 0;
            this.scroll.scrollLeft = 0;
            this.schedule();
        }

        rowsAppended() {
            if (this.rows.length <= 200) {
                // early chunks decide the column widths
                this.widths = this.columns.map((c, i) => Math.max(this.widths[i] || 0, this.autoWidth(i)));
                this.renderHeader();
            }
            this.schedule();
        }

        autoWidth(i) {
            const c = this.columns[i];
            let chars = c.name.length + 2;
            const n = Math.min(this.rows.length, 100);
            for (let r = 0; r < n; r++) {
                const v = this.rows[r][i];
                const len = v === null ? (this.opts.nullText || '').length : displayText(v).length;
                if (len > chars) {
                    chars = len;
                }
            }
            return Math.max(MIN_WIDTH, Math.min(MAX_AUTO_WIDTH, chars * 7.5 + 16));
        }

        rowNumberWidth() {
            return String(this.rows.length).length * 8 + 20;
        }

        totalWidth() {
            return this.rowNumberWidth() + this.widths.reduce((a, b) => a + b, 0);
        }

        renderHeader() {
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
            this.body.style.height = this.rows.length * ROW_HEIGHT + 'px';
            const top = Math.max(0, this.scroll.scrollTop);
            const height = this.scroll.clientHeight;
            const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
            const last = Math.min(this.rows.length, Math.ceil((top + height) / ROW_HEIGHT) + OVERSCAN);
            const nullText = this.opts.nullText || '';
            const rnw = this.rowNumberWidth() + 'px';
            const total = this.totalWidth() + 'px';
            const out = [];
            for (let r = first; r < last; r++) {
                const data = this.rows[r];
                const row = el('div', 'grid-row');
                row.style.top = r * ROW_HEIGHT + 'px';
                row.style.width = total;
                const num = el('div', 'grid-cell grid-rownum', String(r + 1));
                num.style.width = rnw;
                num.dataset.row = String(r);
                row.append(num);
                for (let c = 0; c < this.columns.length; c++) {
                    const v = data[c];
                    let cls = 'grid-cell';
                    let text;
                    if (v === null || v === undefined) {
                        cls += ' null';
                        text = nullText;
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
                    const cell = el('div', cls, text);
                    cell.style.width = this.widths[c] + 'px';
                    cell.dataset.row = String(r);
                    cell.dataset.col = String(c);
                    row.append(cell);
                }
                out.push(row);
            }
            this.body.replaceChildren(...out);
        }

        // ------------------------------------------------------------ selection

        hit(target) {
            const t = target.closest ? target.closest('[data-row], [data-col], [data-corner], [data-resize]') : null;
            if (!t) {
                return null;
            }
            return {
                row: t.dataset.row !== undefined ? Number(t.dataset.row) : null,
                col: t.dataset.col !== undefined ? Number(t.dataset.col) : null,
                corner: Boolean(t.dataset.corner),
                resize: t.dataset.resize !== undefined ? Number(t.dataset.resize) : null,
            };
        }

        onMouseDown(e) {
            if (e.button !== 0) {
                return;
            }
            const h = this.hit(e.target);
            if (!h) {
                return;
            }
            if (h.resize !== null) {
                e.preventDefault();
                this.resizing = { col: h.resize, x: e.clientX, w: this.widths[h.resize] };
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
            this.schedule();
        }

        onMouseMove(e) {
            if (this.resizing) {
                const w = Math.max(MIN_WIDTH, this.resizing.w + e.clientX - this.resizing.x);
                this.widths[this.resizing.col] = w;
                this.renderHeader();
                this.schedule();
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
                    this.schedule();
                }
            }
        }

        selectAll() {
            if (!this.rows.length || !this.columns.length) {
                return;
            }
            this.ranges = [{ r1: 0, c1: 0, r2: this.rows.length - 1, c2: this.columns.length - 1 }];
            this.schedule();
        }

        onKey(e) {
            const mod = e.ctrlKey || e.metaKey;
            if (mod && e.key.toLowerCase() === 'c') {
                e.preventDefault();
                const text = this.selectionTsv();
                if (text !== null && this.opts.onCopy) {
                    this.opts.onCopy(text);
                }
                return;
            }
            if (mod && e.key.toLowerCase() === 'a') {
                e.preventDefault();
                this.selectAll();
                return;
            }
            const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
                PageUp: [-20, 0], PageDown: [20, 0], Home: [0, -1e9], End: [0, 1e9] };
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
            this.schedule();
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

        /** Selected cells as TSV (union of selected rows × union of selected columns), header-less. */
        selectionTsv() {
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
            const cs = [...cols].sort((a, b) => a - b);
            const lines = [...rows].sort((a, b) => a - b).map(r =>
                cs.map(c => tsvField(copyText(this.rows[r][c], ''))).join('\t'));
            return lines.join('\n');
        }
    }

    root.DbGrid = Grid;
})(typeof window !== 'undefined' ? window : globalThis);
