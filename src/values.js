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
 * Full byte values stay on the host, so the webview gets only a preview and asks for the bytes when the user opens
 * or saves one. Oldest values go first when the total grows past the cap.
 */
class BlobStore {
    constructor(maxBytes = 64 * 1024 * 1024) {
        this.maxBytes = maxBytes;
        this.bytes = 0;
        this.map = new Map(); // ref -> Buffer, in insertion order
        this.next = 1;
    }

    /** @returns {string|null} ref, or null when the value alone is larger than the cap */
    put(buf) {
        if (buf.length > this.maxBytes) {
            return null;
        }
        const ref = 'b' + this.next++;
        this.map.set(ref, buf);
        this.bytes += buf.length;
        for (const [k, v] of this.map) {
            if (this.bytes <= this.maxBytes) {
                break;
            }
            this.map.delete(k);
            this.bytes -= v.length;
        }
        return ref;
    }

    get(ref) {
        return this.map.get(ref) || null;
    }
}

/**
 * A value the webview can render: null, a string, or for bytes `{ bin: true, size, hex, mime, ref }` with only the
 * first bytes as hex; `ref` finds the full bytes in a BlobStore.
 * @param {*} v
 * @param {BlobStore} [blobs]
 */
function toCell(v, blobs) {
    if (v === null || v === undefined) {
        return null;
    }
    if (typeof v === 'string') {
        return v;
    }
    if (Buffer.isBuffer(v)) {
        const hex = v.subarray(0, PREVIEW_BYTES).toString('hex');
        const cell = { bin: true, size: v.length, hex, mime: sniffMime(v) };
        const ref = blobs ? blobs.put(v) : null;
        if (ref) {
            cell.ref = ref;
        }
        return cell;
    }
    if (typeof v === 'bigint') {
        return v.toString();
    }
    if (typeof v === 'object') {
        return JSON.stringify(v);
    }
    return String(v);
}

function toRow(row, blobs) {
    return row.map(v => toCell(v, blobs));
}

module.exports = { toCell, toRow, sniffMime, BlobStore };
