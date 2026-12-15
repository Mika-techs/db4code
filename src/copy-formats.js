'use strict';
// "Copy As" formats for selected result cells. Cells are what the webview holds: a string (exact server text), null,
// or bytes `{ bin, size, hex }`, where `hex` covers all bytes only when the host still had them. SQL text comes from
// the dialect, so this file stays database-neutral.

const FORMATS = {
    tsv: 'TSV',
    'tsv-header': 'TSV with Header',
    csv: 'CSV',
    json: 'JSON',
    markdown: 'Markdown Table',
    'sql-insert': 'SQL INSERT Statements',
    'sql-in': 'SQL IN List',
};

const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

function isFullBytes(cell) {
    return cell.hex.length >= cell.size * 2;
}

/** Text of a cell for the text formats: bytes as 0x… hex (… marks a cut preview). */
function plain(cell, nullText) {
    if (cell === null || cell === undefined) {
        return nullText;
    }
    if (typeof cell === 'object') {
        return '0x' + cell.hex + (isFullBytes(cell) ? '' : '…');
    }
    return cell;
}

function tsvField(s) {
    return /[\t\n\r"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function csvField(s) {
    return /[,\n\r"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function markdownField(s) {
    return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

/**
 * @param {string} format  key of FORMATS
 * @param {{name: string, numeric?: boolean, schema?: string|null, table?: string|null}[]} columns
 * @param {Array<Array<string|null|object>>} rows  selected cells, one array per row, in column order
 * @param {object} dialect  quoteIdent, qualify, sqlLiteral
 * @returns {string}
 */
function formatCopy(format, columns, rows, dialect) {
    switch (format) {
        case 'tsv':
        case 'tsv-header': {
            const lines = rows.map(r => r.map(c => tsvField(plain(c, ''))).join('\t'));
            if (format === 'tsv-header') {
                lines.unshift(columns.map(c => tsvField(c.name)).join('\t'));
            }
            return lines.join('\n');
        }
        case 'csv':
            return [columns.map(c => csvField(c.name)).join(','),
                ...rows.map(r => r.map(c => csvField(plain(c, ''))).join(','))].join('\n');
        case 'json': {
            const objs = rows.map(r => '  {' + columns.map((col, i) => {
                const c = r[i];
                let v;
                if (c === null || c === undefined) {
                    v = 'null';
                } else if (typeof c === 'string' && col.numeric && JSON_NUMBER.test(c)) {
                    v = c; // exact digits, never through a JavaScript number
                } else {
                    v = JSON.stringify(plain(c, ''));
                }
                return `${JSON.stringify(col.name)}: ${v}`;
            }).join(', ') + '}');
            return rows.length ? '[\n' + objs.join(',\n') + '\n]' : '[]';
        }
        case 'markdown': {
            const head = '| ' + columns.map(c => markdownField(c.name)).join(' | ') + ' |';
            const sep = '| ' + columns.map(c => (c.numeric ? '---:' : '---')).join(' | ') + ' |';
            const body = rows.map(r => '| ' + r.map(c => markdownField(plain(c, 'NULL'))).join(' | ') + ' |');
            return [head, sep, ...body].join('\n');
        }
        case 'sql-insert': {
            checkBytes(rows);
            const tables = [...new Set(columns.map(c => c.table).filter(Boolean))];
            const schemas = [...new Set(columns.map(c => c.schema).filter(Boolean))];
            const target = tables.length === 1
                ? dialect.qualify(schemas.length === 1 ? schemas[0] : null, tables[0])
                : dialect.quoteIdent('my_table');
            const cols = columns.map(c => dialect.quoteIdent(c.name)).join(', ');
            return rows.map(r => `INSERT INTO ${target} (${cols}) VALUES (` +
                r.map((c, i) => dialect.sqlLiteral(c, columns[i].numeric)).join(', ') + ');').join('\n');
        }
        case 'sql-in': {
            checkBytes(rows);
            const items = rows.map(r => {
                const vals = r.map((c, i) => dialect.sqlLiteral(c, columns[i].numeric));
                return vals.length === 1 ? vals[0] : '(' + vals.join(', ') + ')';
            });
            return '(' + items.join(', ') + ')';
        }
        default:
            throw new Error(`Unknown copy format: ${format}`);
    }
}

function checkBytes(rows) {
    for (const r of rows) {
        for (const c of r) {
            if (c && typeof c === 'object' && !isFullBytes(c)) {
                throw new Error('Some byte values are no longer in memory. Run the statement again and copy then.');
            }
        }
    }
}

module.exports = { FORMATS, formatCopy };
