'use strict';
// CSV reading for the import: a streaming parser (quoted fields may hold separators, quotes and line breaks) and a
// guess of the separator from the first lines.

class CsvParser {
    constructor(separator = ',') {
        this.sep = separator;
        this.field = '';
        this.row = [];
        this.quoted = false;
        this.afterQuote = false; // a quote just closed; "" continues the field
        this.line = 1; // line where the current row started
        this.lineNow = 1;
        this.pendingCr = false;
    }

    /** Rows completed by this chunk: `{ fields, line }`. */
    push(text) {
        const out = [];
        const endRow = () => {
            this.row.push(this.field);
            out.push({ fields: this.row, line: this.line });
            this.row = [];
            this.field = '';
            this.line = this.lineNow;
        };
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (this.pendingCr) {
                this.pendingCr = false;
                if (c === '\n') {
                    continue;
                }
            }
            if (this.quoted) {
                if (c === '"') {
                    this.quoted = false;
                    this.afterQuote = true;
                } else {
                    if (c === '\n') {
                        this.lineNow++;
                    }
                    this.field += c;
                }
                continue;
            }
            if (c === '"') {
                if (this.afterQuote) {
                    this.field += '"';
                    this.quoted = true;
                    this.afterQuote = false;
                } else if (this.field === '') {
                    this.quoted = true;
                } else {
                    this.field += c;
                }
                continue;
            }
            this.afterQuote = false;
            if (c === this.sep) {
                this.row.push(this.field);
                this.field = '';
            } else if (c === '\n' || c === '\r') {
                this.lineNow++;
                if (c === '\r') {
                    this.pendingCr = true;
                }
                endRow();
            } else {
                this.field += c;
            }
        }
        return out;
    }

    /** The last row when the text did not end with a line break. */
    end() {
        if (this.field !== '' || this.row.length) {
            this.row.push(this.field);
            const r = { fields: this.row, line: this.line };
            this.row = [];
            this.field = '';
            return [r];
        }
        return [];
    }
}

/** The separator that splits the first lines into the same number (> 1) of fields most often. */
function guessSeparator(sample) {
    let best = ',';
    let bestScore = 0;
    for (const sep of [',', ';', '\t', '|']) {
        const p = new CsvParser(sep);
        const rows = p.push(sample.slice(0, 64 * 1024)).slice(0, 20);
        if (rows.length < 1) {
            continue;
        }
        const counts = rows.map(r => r.fields.length);
        const n = counts[0];
        const same = counts.filter(c => c === n).length;
        const score = n > 1 ? same * n : 0;
        if (score > bestScore) {
            bestScore = score;
            best = sep;
        }
    }
    return best;
}

/** Decodes file bytes: UTF-8 (a BOM is dropped) or ISO-8859-1. */
function decode(buf, encoding) {
    if (encoding === 'latin1') {
        return buf.toString('latin1');
    }
    const s = buf.toString('utf8');
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

module.exports = { CsvParser, guessSeparator, decode };

/**
 * Imports a CSV file into a table in batches of parameterized INSERTs. A failing batch is retried row by row, so
 * the failing rows are known; with onError 'stop' the import ends at the first of them (rows before it stay).
 * @param {object} p
 * @param {object} p.session  needs dialect and change(key, sql, values)
 * @param {string} p.key
 * @param {string} p.schema
 * @param {string} p.table
 * @param {string} p.file
 * @param {{encoding: string, separator: string, header: boolean}} p.format
 * @param {{column: string, index: number}[]} p.mapping  table column ← CSV field index
 * @param {boolean} p.emptyAsNull
 * @param {number} p.batchSize
 * @param {'stop'|'skip'} p.onError
 * @param {(n: {rows: number, inserted: number, failed: number, bytes: number, total: number}) => void} [p.onProgress]
 * @param {() => boolean} [p.isCancelled]
 */
async function importCsv(p) {
    const fs = require('fs');
    const { StringDecoder } = require('string_decoder');
    const d = p.session.dialect;
    const cols = p.mapping.map(m => m.column);
    if (!cols.length) {
        throw new Error('No column is mapped.');
    }
    const batchSize = Math.max(1, Math.min(p.batchSize || 500, Math.floor(d.maxParams / cols.length)));
    const total = fs.statSync(p.file).size;
    const parser = new CsvParser(p.format.separator);
    const decoder = p.format.encoding === 'latin1' ? null : new StringDecoder('utf8');
    const errors = [];
    let rows = 0;
    let inserted = 0;
    let failed = 0;
    let bytes = 0;
    let first = true;
    let batch = [];
    let stopped = false;

    const valuesOf = fields => p.mapping.map(m => {
        const v = fields[m.index];
        return v === undefined || (p.emptyAsNull && v === '') ? null : v;
    });
    const insert = async list => {
        const values = list.flatMap(r => r.values);
        await p.session.change(p.key, d.insertRowsSql(p.schema, p.table, cols, list.length), values);
    };
    const flush = async () => {
        if (!batch.length) {
            return;
        }
        const list = batch;
        batch = [];
        try {
            await insert(list);
            inserted += list.length;
        } catch {
            for (const r of list) {
                try {
                    await insert([r]);
                    inserted++;
                } catch (err) {
                    failed++;
                    if (errors.length < 100) {
                        errors.push({ line: r.line, message: d.describeError(err).message });
                    }
                    if (p.onError === 'stop') {
                        stopped = true;
                        return;
                    }
                }
            }
        }
    };
    const take = async parsed => {
        for (const r of parsed) {
            if (first) {
                first = false;
                if (p.format.header) {
                    continue;
                }
            }
            if (r.fields.length === 1 && r.fields[0] === '') {
                continue; // blank line
            }
            rows++;
            batch.push({ line: r.line, values: valuesOf(r.fields) });
            if (batch.length >= batchSize) {
                await flush();
                if (stopped) {
                    return;
                }
            }
        }
    };

    const stream = fs.createReadStream(p.file, { highWaterMark: 1024 * 1024 });
    let bom = true;
    try {
        for await (const chunk of stream) {
            if (p.isCancelled && p.isCancelled()) {
                return { rows, inserted, failed, errors, stopped, cancelled: true };
            }
            bytes += chunk.length;
            let text = decoder ? decoder.write(chunk) : chunk.toString('latin1');
            if (bom) {
                bom = false;
                if (text.charCodeAt(0) === 0xfeff) {
                    text = text.slice(1);
                }
            }
            await take(parser.push(text));
            if (stopped) {
                return { rows, inserted, failed, errors, stopped, cancelled: false };
            }
            if (p.onProgress) {
                p.onProgress({ rows, inserted, failed, bytes, total });
            }
        }
    } finally {
        stream.destroy();
    }
    await take([...(decoder ? parser.push(decoder.end()) : []), ...parser.end()]);
    if (!stopped) {
        await flush();
    }
    if (p.onProgress) {
        p.onProgress({ rows, inserted, failed, bytes: total, total });
    }
    return { rows, inserted, failed, errors, stopped, cancelled: false };
}

/** The first rows of a file for the preview, and whether the first row looks like a header. */
function previewCsv(buf, format) {
    const text = decode(buf, format.encoding);
    const separator = format.separator || guessSeparator(text);
    const parser = new CsvParser(separator);
    const rows = parser.push(text).filter(r => !(r.fields.length === 1 && r.fields[0] === '')).slice(0, 21)
        .map(r => r.fields);
    const firstRow = rows[0] || [];
    const looksLikeHeader = firstRow.length > 0 && firstRow.every(f => f.trim() !== '' &&
        !/^[-+]?\d+([.,]\d+)?$/.test(f.trim()));
    return { separator, rows, looksLikeHeader };
}

module.exports.importCsv = importCsv;
module.exports.previewCsv = previewCsv;
