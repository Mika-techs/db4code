'use strict';
// Cell values on their way to the webview. Values arrive as strings (numbers and dates included), null, or Buffers;
// nothing here turns a value into a JavaScript number.

const PREVIEW_BYTES = 32;

const SIGNATURES = [
    { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
    { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
    { mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
];

function sniffMime(buf) {
    const s = SIGNATURES.find(sig => sig.bytes.every((b, i) => buf[i] === b));
    return s ? s.mime : null;
}

/**
 * A value the webview can render: null, a string, or for bytes `{ bin: true, size, hex, mime }` with only the first
 * bytes as hex.
 */
function toCell(v) {
    if (v === null || v === undefined) {
        return null;
    }
    if (typeof v === 'string') {
        return v;
    }
    if (Buffer.isBuffer(v)) {
        return { bin: true, size: v.length, hex: v.subarray(0, PREVIEW_BYTES).toString('hex'), mime: sniffMime(v) };
    }
    if (typeof v === 'bigint') {
        return v.toString();
    }
    if (typeof v === 'object') {
        return JSON.stringify(v);
    }
    return String(v);
}

function toRow(row) {
    return row.map(toCell);
}

module.exports = { toCell, toRow, sniffMime };
