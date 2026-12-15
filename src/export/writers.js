'use strict';
// Export formats as streaming writers: `start()` once, `rows(batch)` for each batch of rows, `end()` once; each
// returns text to append. Rows are what the driver delivers: strings (numbers and dates exact), null, or Buffers.

const FORMATS = { csv: 'CSV', json: 'JSON', sql: 'SQL INSERT statements', markdown: 'Markdown table' };

function hex(v) {
    return '0x' + v.toString('hex');
}

function plain(v, nullText) {
    if (v === null || v === undefined) {
        return nullText;
    }
    return Buffer.isBuffer(v) ? hex(v) : String(v);
}

function csvWriter(columns, o) {
    const sep = o.separator || ',';
    const eol = '\r\n';
    const field = v => {
        const s = plain(v, '');
        return o.quoteAll || s.includes(sep) || /["\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return {
        start: () => (o.header === false ? '' : columns.map(c => field(c.name)).join(sep) + eol),
        rows: rows => rows.map(r => r.map(field).join(sep) + eol).join(''),
        end: () => '',
    };
}

const NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

function jsonWriter(columns) {
    // duplicate column names (a JOIN of two id columns) get a suffix, so no value is lost
    const seen = new Map();
    const keys = columns.map(c => {
        const n = (seen.get(c.name) || 0) + 1;
        seen.set(c.name, n);
        return JSON.stringify(n === 1 ? c.name : `${c.name}_${n}`);
    });
    let first = true;
    const value = (v, i) => {
        if (v === null || v === undefined) {
            return 'null';
        }
        if (Buffer.isBuffer(v)) {
            return JSON.stringify(hex(v));
        }
        // numbers stay exact: written as the server's digits, never through a JavaScript number
        return columns[i].numeric && NUMBER.test(v) ? v : JSON.stringify(String(v));
    };
    return {
        start: () => '[',
        rows: rows => rows.map(r => {
            const fields = r.map((v, i) => `${keys[i]}: ${value(v, i)}`).join(', ');
            const text = (first ? '\n' : ',\n') + '  {' + fields + '}';
            first = false;
            return text;
        }).join(''),
        end: () => (first ? ']\n' : '\n]\n'),
    };
}

function sqlWriter(columns, o, dialect) {
    const size = Math.max(1, o.batchSize || 100);
    const names = columns.map(c => c.name);
    const target = o.target;
    const literal = (v, i) => dialect.sqlLiteral(Buffer.isBuffer(v) ? { hex: v.toString('hex') } : v,
        columns[i].numeric);
    let pending = [];
    const flush = all => {
        let out = '';
        while (pending.length >= size || (all && pending.length)) {
            const chunk = pending.splice(0, size);
            out += dialect.insertLiteralRows(target, names, chunk) + ';\n';
        }
        return out;
    };
    return {
        start: () => '',
        rows: rows => {
            for (const r of rows) {
                pending.push(r.map(literal));
            }
            return flush(false);
        },
        end: () => flush(true),
    };
}

function markdownWriter(columns) {
    const cell = v => plain(v, 'NULL').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    return {
        start: () => '| ' + columns.map(c => cell(c.name)).join(' | ') + ' |\n' +
            '| ' + columns.map(c => (c.numeric ? '---:' : '---')).join(' | ') + ' |\n',
        rows: rows => rows.map(r => '| ' + r.map(cell).join(' | ') + ' |\n').join(''),
        end: () => '',
    };
}

/**
 * @param {'csv'|'json'|'sql'|'markdown'} format
 * @param {{name: string, numeric?: boolean}[]} columns
 * @param {object} o  csv: separator, header, quoteAll; sql: target (quoted table name), batchSize
 * @param {object} dialect
 */
function createWriter(format, columns, o, dialect) {
    switch (format) {
        case 'csv':
            return csvWriter(columns, o);
        case 'json':
            return jsonWriter(columns);
        case 'sql':
            return sqlWriter(columns, o, dialect);
        case 'markdown':
            return markdownWriter(columns);
        default:
            throw new Error(`Unknown export format: ${format}`);
    }
}

const EXTENSIONS = { csv: 'csv', json: 'json', sql: 'sql', markdown: 'md' };

module.exports = { createWriter, FORMATS, EXTENSIONS };
