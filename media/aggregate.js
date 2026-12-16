'use strict';
// Sum, average, minimum and maximum of selected grid cells, shown under the grid. Numbers arrive as the server's
// text and are added as scaled BigInts, so DECIMAL and BIGINT stay exact; only values in exponent notation (FLOAT,
// DOUBLE) fall back to JavaScript numbers, and the result says so. Loaded by the webviews and by the unit tests.
/* global window */

(function (root) {
    const EXACT = /^([+-]?)(\d+)(?:\.(\d+))?$/;
    const AVG_EXTRA_DIGITS = 6;

    /** `{ int: BigInt, scale }` for an exact decimal text, or null. */
    function parseExact(s) {
        const m = EXACT.exec(s);
        if (!m) {
            return null;
        }
        const frac = m[3] || '';
        const int = BigInt(m[2] + frac);
        return { int: m[1] === '-' ? -int : int, scale: frac.length };
    }

    function rescale(v, scale) {
        return v.int * 10n ** BigInt(scale - v.scale);
    }

    function format(int, scale) {
        const neg = int < 0n;
        let digits = (neg ? -int : int).toString();
        if (scale > 0) {
            digits = digits.padStart(scale + 1, '0');
            digits = digits.slice(0, -scale) + '.' + digits.slice(-scale);
            digits = digits.replace(/\.?0+$/, '');
        }
        return (neg && digits !== '0' ? '-' : '') + digits;
    }

    /** a / b rounded half away from zero, as a decimal text with up to `scale` fraction digits. */
    function divide(int, scale, count) {
        const extra = scale + AVG_EXTRA_DIGITS;
        const num = int * 10n ** BigInt(AVG_EXTRA_DIGITS);
        const q = num / count;
        const r = num % count;
        const rounded = (r < 0n ? -r : r) * 2n >= count ? q + (num < 0n ? -1n : 1n) : q;
        return format(rounded, extra);
    }

    /**
     * @param {Array<string|null|object>} cells  selected cell values (null: NULL, objects: bytes or DEFAULT)
     * @param {boolean[]} numeric  for each cell, whether its column is numeric
     * @returns {{count: number, values: number, sum?: string, avg?: string, min?: string, max?: string,
     *     approximate?: boolean}}  count: non-null cells; values: numbers among them
     */
    function aggregate(cells, numeric) {
        let count = 0;
        const exact = [];
        const approx = [];
        cells.forEach((v, i) => {
            if (v === null || v === undefined || (typeof v === 'object' && v.def)) {
                return;
            }
            count++;
            if (typeof v !== 'string' || !numeric[i]) {
                return;
            }
            const p = parseExact(v.trim());
            if (p) {
                exact.push({ ...p, text: v.trim() });
            } else if (v.trim() !== '' && Number.isFinite(Number(v))) {
                approx.push(Number(v));
            }
        });
        const values = exact.length + approx.length;
        const out = { count, values };
        if (!values) {
            return out;
        }
        if (approx.length) {
            const all = [...approx, ...exact.map(e => Number(e.text))];
            const sum = all.reduce((a, b) => a + b, 0);
            return { ...out, approximate: true, sum: String(sum), avg: String(sum / all.length),
                min: String(Math.min(...all)), max: String(Math.max(...all)) };
        }
        const scale = Math.max(...exact.map(e => e.scale));
        let sum = 0n;
        let min = exact[0];
        let max = exact[0];
        for (const e of exact) {
            const v = rescale(e, scale);
            sum += v;
            if (v < rescale(min, scale)) {
                min = e;
            }
            if (v > rescale(max, scale)) {
                max = e;
            }
        }
        return { ...out, sum: format(sum, scale), avg: divide(sum, scale, BigInt(exact.length)),
            min: min.text, max: max.text };
    }

    /** One line for the status area, or '' when fewer than two cells are selected. */
    function summaryText(cells, numeric) {
        if (cells.length < 2) {
            return '';
        }
        const a = aggregate(cells, numeric);
        if (!a.values) {
            return `Count: ${a.count}`;
        }
        const t = a.approximate ? '≈' : '';
        return `Sum: ${t}${a.sum} · Avg: ${t}${a.avg} · Min: ${a.min} · Max: ${a.max} · Count: ${a.count}`;
    }

    const api = { aggregate, summaryText };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        root.DbAggregate = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
