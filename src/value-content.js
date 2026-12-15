'use strict';
// What opening a cell value shows: text as it is, JSON indented (numbers untouched), bytes as a hex dump or as an
// image file. Plain Node, so it can be tested without VS Code.

const { formatJson, looksLikeJson } = require('./json-format');

const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif' };

function safeName(s) {
    return String(s).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80) || 'value';
}

/**
 * @param {string|null|{bin: true, size: number, mime: string|null, ref?: string}} cell
 * @param {{name: string, type: string, table?: string|null}} column
 * @param {number} row  0-based row index in the result
 * @returns {{kind: 'null'} | {kind: 'text', text: string, language: string, name: string}
 *     | {kind: 'binary', ref: string|null, mime: string|null, size: number, name: string}}
 */
function describeValue(cell, column, row) {
    const base = safeName(`${column.table ? column.table + '.' : ''}${column.name}-row${row + 1}`);
    if (cell === null || cell === undefined) {
        return { kind: 'null' };
    }
    if (typeof cell === 'object') {
        return {
            kind: 'binary',
            ref: cell.ref || null,
            mime: cell.mime || null,
            size: cell.size,
            name: `${base}.${IMAGE_EXT[cell.mime] || 'bin'}`,
        };
    }
    if (/^json$/i.test(column.type) || looksLikeJson(cell)) {
        const text = formatJson(cell);
        // only call it JSON when it really parsed as JSON (formatJson returns bad input unchanged)
        if (text !== cell || /^json$/i.test(column.type)) {
            return { kind: 'text', text, language: 'json', name: `${base}.json` };
        }
    }
    return { kind: 'text', text: cell, language: 'plaintext', name: `${base}.txt` };
}

/** Classic hex dump: offset, 16 bytes in hex, printable ASCII. */
function hexDump(buf, maxBytes = 1024 * 1024) {
    const lines = [];
    const n = Math.min(buf.length, maxBytes);
    for (let off = 0; off < n; off += 16) {
        const chunk = buf.subarray(off, Math.min(off + 16, n));
        const hex = [...chunk].map(b => b.toString(16).padStart(2, '0'));
        const left = hex.slice(0, 8).join(' ');
        const right = hex.slice(8).join(' ');
        const ascii = [...chunk].map(b => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
        lines.push(`${off.toString(16).padStart(8, '0')}  ${left.padEnd(23)}  ${right.padEnd(23)}  |${ascii}|`);
    }
    if (buf.length > n) {
        lines.push(`… ${buf.length - n} more bytes not shown`);
    }
    return lines.join('\n') + '\n';
}

module.exports = { describeValue, hexDump };
