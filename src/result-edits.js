'use strict';
// Whether a console result can be edited in place, as in IntelliJ: a plain SELECT whose columns come from one table,
// with the columns that identify a row (decision 22) among them. Plain Node.

const { rowIdentity } = require('./editing');

/**
 * The one table the result's columns come from, or null when they come from none or several.
 * @param {{schema?: string|null, table?: string|null, column?: string|null}[]} columns  result columns
 * @returns {{schema: string|null, table: string}|null}
 */
function sourceTable(columns) {
    const keys = new Map();
    for (const c of columns) {
        if (c.table && c.column) {
            keys.set(`${c.schema || ''}\0${c.table}`, { schema: c.schema || null, table: c.table });
        }
    }
    return keys.size === 1 ? [...keys.values()][0] : null;
}

/**
 * @param {object} p
 * @param {object[]} p.columns  result columns (name, schema, table, column, …)
 * @param {{schema: string|null, table: string}} p.source  from `sourceTable`
 * @param {object[]} p.tableColumns  the table's columns from the metadata
 * @param {object[]} p.indexes  the table's indexes from the metadata
 * @param {object} p.dialect  editKind, enumValues
 * @param {boolean} [p.isView]
 * @param {string} [p.readOnlyReason]  set when the connection may not change data
 * @returns {{editable: boolean, reason: string, title: string, schema: string|null, table: string,
 *     cols: (object|null)[], keyCols: string[], columns: object[]}}
 *   `cols` per result column (null: not written back), `columns` the table columns for planning statements
 */
function resultEditInfo(p) {
    const { source, dialect: d } = p;
    const title = `${source.schema ? source.schema + '.' : ''}${source.table}`;
    const identity = p.tableColumns.length ? rowIdentity(p.tableColumns, p.indexes) : null;
    const keyCols = identity ? identity.columns : [];
    const byName = new Map(p.tableColumns.map(c => [c.name, c]));
    const seen = new Set();
    const columns = [];
    const cols = p.columns.map(rc => {
        const tc = rc.table === source.table && (rc.schema || null) === source.schema && rc.column
            ? byName.get(rc.column) : null;
        // a column selected twice is written through its first occurrence only
        if (!tc || seen.has(tc.name)) {
            return null;
        }
        seen.add(tc.name);
        const col = {
            source: tc.name,
            name: tc.name,
            type: tc.type,
            nullable: tc.nullable,
            defaultValue: tc.defaultValue,
            autoIncrement: Boolean(tc.autoIncrement),
            editKind: d.editKind(tc),
            enumValues: d.enumValues(tc.type),
            key: keyCols.includes(tc.name),
        };
        columns.push(col);
        return col;
    });
    let reason = '';
    if (p.readOnlyReason) {
        reason = p.readOnlyReason;
    } else if (p.isView) {
        reason = `Read-only: ${title} is a view.`;
    } else if (!p.tableColumns.length) {
        reason = `Read-only: ${title} was not found in the metadata (a view or a temporary table?).`;
    } else if (!identity) {
        reason = `Read-only: ${title} has no primary key and no unique key over NOT NULL columns, so changed rows ` +
            'could not be found again.';
    } else {
        const missing = keyCols.filter(k => !seen.has(k));
        if (missing.length) {
            reason = `Read-only: add ${missing.join(', ')} to the query to edit its rows.`;
        }
    }
    return { editable: !reason, reason, title, schema: source.schema, table: source.table, cols, keyCols, columns };
}

module.exports = { sourceTable, resultEditInfo };
