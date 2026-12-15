'use strict';
// What an ER diagram shows: tables with their columns, and relations from declared foreign keys plus the user's
// virtual relations. Plain Node; the webview lays it out with ELK.

const crypto = require('crypto');

/**
 * Tables to show: all of the schema, the selected ones, or (for one selected table) that table and the tables it
 * references or is referenced by.
 * @param {string[]} all  table names of the schema
 * @param {string[]|null} selected
 * @param {{table: string, refTable: string, refSchema?: string}[]} relations  in this schema
 */
function pickTables(all, selected, relations) {
    if (!selected || !selected.length) {
        return all;
    }
    if (selected.length > 1) {
        return all.filter(t => selected.includes(t));
    }
    const one = selected[0];
    const set = new Set([one]);
    for (const r of relations) {
        if (r.table === one) {
            set.add(r.refTable);
        }
        if (r.refTable === one) {
            set.add(r.table);
        }
    }
    return all.filter(t => set.has(t));
}

/**
 * @param {object} p
 * @param {string} p.schema
 * @param {string[]} p.tables  tables to show
 * @param {{name: string, kind: string, comment?: string}[]} p.tableInfo
 * @param {{table: string, name: string, type: string, nullable: boolean, key: string}[]} p.columns
 * @param {{table: string, primary: boolean, columns: string[]}[]} p.indexes
 * @param {{table: string, name: string, columns: string[], refSchema: string, refTable: string,
 *   refColumns: string[]}[]} p.foreignKeys
 * @param {{schema: string, table: string, columns: string[], refSchema: string, refTable: string,
 *   refColumns: string[]}[]} p.virtual  virtual relations of the connection
 * @returns {{nodes: object[], edges: object[]}}
 */
function buildDiagram(p) {
    const shown = new Set(p.tables);
    const info = new Map(p.tableInfo.map(t => [t.name, t]));
    const pk = new Map();
    for (const ix of p.indexes) {
        if (ix.primary) {
            pk.set(ix.table, new Set(ix.columns));
        }
    }
    const edges = [];
    const fkCols = new Map(); // table -> Set of columns in a relation
    const mark = (table, cols) => {
        if (!fkCols.has(table)) {
            fkCols.set(table, new Set());
        }
        for (const c of cols) {
            fkCols.get(table).add(c);
        }
    };
    for (const fk of p.foreignKeys) {
        if (shown.has(fk.table) && fk.refSchema === p.schema && shown.has(fk.refTable)) {
            edges.push({ id: `fk:${fk.table}:${fk.name}`, from: fk.table, fromCols: fk.columns, to: fk.refTable,
                toCols: fk.refColumns, virtual: false, name: fk.name });
            mark(fk.table, fk.columns);
        }
    }
    p.virtual.forEach((v, i) => {
        if (v.schema === p.schema && v.refSchema === p.schema && shown.has(v.table) && shown.has(v.refTable)) {
            edges.push({ id: `v:${i}`, from: v.table, fromCols: v.columns, to: v.refTable, toCols: v.refColumns,
                virtual: true, index: i, name: 'virtual' });
            mark(v.table, v.columns);
        }
    });
    const byTable = new Map();
    for (const c of p.columns) {
        if (shown.has(c.table)) {
            if (!byTable.has(c.table)) {
                byTable.set(c.table, []);
            }
            byTable.get(c.table).push(c);
        }
    }
    const nodes = p.tables.map(name => {
        const keys = pk.get(name) || new Set();
        const fks = fkCols.get(name) || new Set();
        const t = info.get(name) || {};
        return {
            id: name,
            name,
            view: t.kind === 'view',
            comment: t.comment || '',
            columns: (byTable.get(name) || []).map(c => ({
                name: c.name, type: c.type, nullable: c.nullable, pk: keys.has(c.name), fk: fks.has(c.name),
            })),
        };
    });
    return { nodes, edges };
}

/** Key under which a diagram's table positions are saved. */
function diagramKey(connId, schema, tables) {
    const tableHash = crypto.createHash('sha1').update([...tables].sort().join('\0')).digest('hex').slice(0, 16);
    return `${connId}/${schema}/${tableHash}`;
}

module.exports = { pickTables, buildDiagram, diagramKey };
