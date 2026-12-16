'use strict';
// Pending changes of the table editor → parameterized statements, run in one transaction. Plain Node: SQL and type
// rules come from the dialect, the connection from the session.

/**
 * @typedef {null|string|{def: true}|{bin: true, size: number, hex: string, ref?: string}} Cell
 *   a cell as the webview holds it; `{def: true}` stands for the column default
 *
 * @typedef {object} Change
 * @property {'update'|'insert'|'delete'} kind
 * @property {number} rowId  the webview's id of the row, sent back with errors
 * @property {number} row    1-based row number shown in the grid, for messages
 * @property {Object<string, Cell>} [key]     original values of the key columns (update, delete)
 * @property {Object<string, Cell>} [values]  new values by column name (update, insert)
 *
 * @typedef {object} PlannedStatement
 * @property {string} sql
 * @property {Array} values
 * @property {string} kind
 * @property {number} rowId
 * @property {string} label  "row 3 (id = 5)", for messages
 */

/**
 * Columns that identify a row: the primary key, or else the shortest unique key whose columns are all NOT NULL.
 * Keys over expressions and partial keys (PostgreSQL `WHERE …`) do not count. Returns null when the table has neither.
 * @param {{name: string, nullable: boolean}[]} columns
 * @param {{name: string, primary: boolean, unique: boolean, columns: string[]}[]} indexes
 * @returns {{index: string, columns: string[]}|null}
 */
function rowIdentity(columns, indexes) {
    const byName = new Map(columns.map(c => [c.name, c]));
    const usable = ix => !ix.partial && ix.columns.length > 0 && ix.columns.every(n => byName.has(n));
    const pk = indexes.find(ix => ix.primary && usable(ix));
    if (pk) {
        return { index: pk.name, columns: pk.columns };
    }
    const uk = indexes
        .filter(ix => ix.unique && usable(ix) && ix.columns.every(n => !byName.get(n).nullable))
        .sort((a, b) => a.columns.length - b.columns.length || (a.name < b.name ? -1 : 1))[0];
    return uk ? { index: uk.name, columns: uk.columns } : null;
}

const ORDER = { delete: 0, update: 1, insert: 2 };

function cap(s) {
    return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function isDefault(cell) {
    return Boolean(cell && typeof cell === 'object' && cell.def);
}

function isBytes(cell) {
    return Boolean(cell && typeof cell === 'object' && cell.bin);
}

/** Text of a key value for messages; never SQL. */
function shownValue(cell) {
    if (cell === null || cell === undefined) {
        return 'NULL';
    }
    if (isBytes(cell)) {
        return '0x' + cell.hex + (cell.size * 2 > cell.hex.length ? '…' : '');
    }
    const s = String(cell);
    return s.length > 40 ? s.slice(0, 39) + '…' : s;
}

/**
 * Turns pending changes into statements: deletes first (a new row may reuse a deleted key), then updates, then
 * inserts. Values are checked against the column types; with any error there are no statements.
 * @param {object} p
 * @param {object} p.dialect
 * @param {string} p.schema
 * @param {string} p.table
 * @param {{name: string, type: string, nullable: boolean, editKind: string}[]} p.columns
 * @param {string[]} p.key  names of the identifying columns
 * @param {Change[]} p.changes
 * @param {(cell: object) => Buffer|null} p.resolveBytes  full bytes of a byte cell, null when no longer in memory
 * @returns {{statements: PlannedStatement[], errors: {rowId: number, column: string|null, message: string}[]}}
 */
function planChanges(p) {
    const { dialect } = p;
    const cols = new Map(p.columns.map(c => [c.name, c]));
    const statements = [];
    const errors = [];
    const changes = [...p.changes].sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.row - b.row);

    for (const ch of changes) {
        const fail = (column, message) => errors.push({ rowId: ch.rowId, column, message });
        const bytes = (cell, column) => {
            const buf = p.resolveBytes(cell);
            if (!buf) {
                fail(column, `The value of ${column} is no longer in memory. Reload the table and load it again.`);
            }
            return buf;
        };

        let key = null;
        let label = `new row ${ch.row}`;
        if (ch.kind !== 'insert') {
            key = [];
            for (const name of p.key) {
                const cell = ch.key ? ch.key[name] : undefined;
                if (cell === undefined || cell === null || isDefault(cell)) {
                    fail(name, `Row ${ch.row} has no value for the key column ${name}.`);
                    continue;
                }
                key.push({ column: name, value: isBytes(cell) ? bytes(cell, name) : cell, shown: shownValue(cell) });
            }
            label = `row ${ch.row} (${key.map(k => `${k.column} = ${k.shown}`).join(', ')})`;
        }

        const set = [];
        for (const [name, cell] of Object.entries(ch.values || {})) {
            const col = cols.get(name);
            if (!col) {
                fail(null, `Unknown column ${name}.`);
                continue;
            }
            if (col.editKind === 'none') {
                fail(name, `${name} cannot be edited (generated or spatial column).`);
                continue;
            }
            if (isDefault(cell)) {
                set.push({ column: name, isDefault: true });
            } else if (cell === null) {
                if (!col.nullable) {
                    fail(name, `${name} cannot be NULL.`);
                    continue;
                }
                set.push({ column: name, value: null });
            } else if (isBytes(cell)) {
                set.push({ column: name, value: bytes(cell, name) });
            } else {
                const text = String(cell);
                const problem = dialect.checkValue(col, text);
                if (problem) {
                    fail(name, `${cap(label)}, ${name}: ${problem}`);
                    continue;
                }
                set.push({ column: name, value: dialect.paramValue(col, text) });
            }
        }

        let st;
        if (ch.kind === 'delete') {
            st = dialect.deleteRow(p.schema, p.table, key);
        } else if (ch.kind === 'update') {
            if (!set.length) {
                continue;
            }
            st = dialect.updateRow(p.schema, p.table, set, key);
        } else {
            st = dialect.insertRow(p.schema, p.table, set);
        }
        statements.push({ ...st, kind: ch.kind, rowId: ch.rowId, label });
    }
    return errors.length ? { statements: [], errors } : { statements, errors };
}

/** "2 updated, 1 inserted, 1 deleted" */
function summarize(changes) {
    const n = { update: 0, insert: 0, delete: 0 };
    for (const c of changes) {
        n[c.kind]++;
    }
    const parts = [];
    if (n.update) {
        parts.push(`${n.update} updated`);
    }
    if (n.insert) {
        parts.push(`${n.insert} inserted`);
    }
    if (n.delete) {
        parts.push(`${n.delete} deleted`);
    }
    return parts.join(', ') || 'no changes';
}

/** All statements with their values written in, for the preview. */
function previewText(statements, dialect) {
    return statements.map(s => dialect.previewSql(s.sql, s.values) + ';').join('\n');
}

/**
 * Runs the statements in one transaction on the connection `key`. Each statement must affect exactly one row;
 * otherwise, or on any error, everything is rolled back.
 * @param {object} p
 * @param {object} p.session  needs `dialect` and `change(key, sql, values)`
 * @param {string} p.key
 * @param {PlannedStatement[]} p.statements
 * @param {(sql: string, ms: number) => void} [p.logSql]  gets the SQL text only, never the values
 * @returns {Promise<{ok: true, count: number} | {ok: false, rowId: number|null, message: string}>}
 */
async function submitPlan(p) {
    const { session } = p;
    const d = session.dialect;
    const started = Date.now();
    const log = sql => {
        if (p.logSql) {
            p.logSql(sql, Date.now() - started);
        }
    };
    await session.change(p.key, d.beginStatement());
    let current = null;
    try {
        for (const st of p.statements) {
            current = st;
            const res = await session.change(p.key, st.sql, st.values);
            log(st.sql);
            if (res.affectedRows !== 1) {
                const what = res.affectedRows === 0
                    ? 'was not found. It was changed or deleted in the meantime'
                    : `matched ${res.affectedRows} rows`;
                throw Object.assign(new Error(`${cap(st.label)} ${what}.`),
                    { conflict: true });
            }
        }
        current = null;
        await session.change(p.key, d.commitStatement());
        log(d.commitStatement());
    } catch (err) {
        try {
            await session.change(p.key, d.rollbackStatement());
        } catch {
            // a lost connection rolls back on the server
        }
        const reason = err && err.conflict ? err.message
            : (current ? `${cap(current.label)}: ` : '') +
              d.describeError(err).message;
        return { ok: false, rowId: current ? current.rowId : null, message: `${reason}\nNothing was saved.` };
    }
    return { ok: true, count: p.statements.length };
}

module.exports = { rowIdentity, planChanges, previewText, submitPlan, summarize };
