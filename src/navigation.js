'use strict';
// Following foreign keys from a row: to the row it references, or to the rows that reference it. Works on the
// metadata's foreign key lists; the WHERE text is written by the dialect. Plain Node.

/**
 * @typedef {object} KeyTarget
 * @property {object} fk       the foreign key, as `listForeignKeys` returns it
 * @property {string} schema   schema of the table to open
 * @property {string} table    table to open
 * @property {{column: string, from: string}[]} pairs  `column` of the target matches the value of `from` in the row
 * @property {string} label    for a pick list
 */

/**
 * Foreign keys of `table` that include `column`, as targets pointing at the referenced table.
 * @param {object[]} fks  foreign keys of the table's schema
 * @returns {KeyTarget[]}
 */
function referencedTargets(fks, table, column) {
    return fks.filter(fk => fk.table === table && fk.columns.includes(column)).map(fk => ({
        fk,
        schema: fk.refSchema,
        table: fk.refTable,
        pairs: fk.refColumns.map((c, i) => ({ column: c, from: fk.columns[i] })),
        label: `${fk.refTable} (${fk.refColumns.join(', ')})`,
    }));
}

/**
 * Foreign keys in `schema` that reference `table`, as targets pointing at the referencing tables. Keys over
 * `column` come first; when none uses it, every referencing key is offered.
 * @param {object[]} fks  foreign keys of `schema`
 * @returns {KeyTarget[]}
 */
function referencingTargets(fks, schema, table, column) {
    const all = fks.filter(fk => fk.refSchema === schema && fk.refTable === table).map(fk => ({
        fk,
        schema,
        table: fk.table,
        pairs: fk.columns.map((c, i) => ({ column: c, from: fk.refColumns[i] })),
        label: `${fk.table} (${fk.columns.join(', ')})`,
    }));
    const over = all.filter(t => t.fk.refColumns.includes(column));
    return over.length ? over : all;
}

/**
 * Values of the row for a target's columns.
 * @param {KeyTarget} target
 * @param {Object<string, any>} values  the row's cells by column name of its table
 * @returns {{pairs: {column: string, value: any}[]} | {error: string}}
 */
function matchValues(target, values) {
    const pairs = [];
    for (const p of target.pairs) {
        if (!Object.prototype.hasOwnProperty.call(values, p.from)) {
            return { error: `The row does not contain ${p.from}, which the foreign key ${target.fk.name} needs.` };
        }
        const v = values[p.from];
        if (v === null || v === undefined) {
            return { error: `${p.from} is NULL, so there is no row to go to.` };
        }
        pairs.push({ column: p.column, value: v });
    }
    return { pairs };
}

/**
 * The cells of a console result row by column name of one table: the table of the column at `index`. Columns of
 * other tables and computed columns are left out.
 * @param {{schema?: string|null, table?: string|null, column?: string|null}[]} columns  result columns
 * @param {Array} row
 * @returns {{schema: string|null, table: string, column: string, values: Object<string, any>} | null}
 */
function rowOfTable(columns, row, index) {
    const at = columns[index];
    if (!at || !at.table || !at.column) {
        return null;
    }
    const values = {};
    columns.forEach((c, i) => {
        if (c.table === at.table && (c.schema || null) === (at.schema || null) && c.column &&
            !Object.prototype.hasOwnProperty.call(values, c.column)) {
            values[c.column] = row[i];
        }
    });
    return { schema: at.schema || null, table: at.table, column: at.column, values };
}

module.exports = { referencedTargets, referencingTargets, matchValues, rowOfTable };
