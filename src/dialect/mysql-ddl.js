'use strict';
// MySQL / MariaDB DDL for the table designer: loading a table as an editable model, and turning an edited model into
// ALTER TABLE (or CREATE TABLE) statements. Never drops and recreates a table. Also DROP and TRUNCATE for the
// explorer. Loaded by mysql.js, which passes its quoting helpers in.

const STRING_TYPES = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set']);
const NUMERIC_DEFAULT = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint', 'decimal', 'numeric',
    'float', 'double', 'real', 'year', 'bit', 'bool', 'boolean']);
const NOW_RE = /^(CURRENT_TIMESTAMP|NOW|LOCALTIME|LOCALTIMESTAMP)(\(\d*\))?$/i;
const FK_RULES = ['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION', 'SET DEFAULT'];
const INDEX_KINDS = ['primary', 'unique', 'index', 'fulltext', 'spatial'];

module.exports = function ddl({ quoteIdent, quoteString, qualify, writeIdent }) {
    function baseType(type) {
        const m = /^\s*([a-z]+)/i.exec(type || '');
        return m ? m[1].toLowerCase() : '';
    }

    /** COLUMN_DEFAULT as SQL text: MariaDB reports SQL already, MySQL the bare value (or an expression). */
    function defaultSql(flavor, x) {
        const v = x.COLUMN_DEFAULT;
        if (v === null || v === undefined) {
            return null;
        }
        const s = String(v);
        if (flavor === 'mariadb') {
            return s === 'NULL' ? null : s;
        }
        if (/DEFAULT_GENERATED/i.test(x.EXTRA || '')) {
            // MySQL shows expression defaults with escaped quotes: _utf8mb4\'a\'
            const expr = s.replace(/\\'/g, "'");
            return NOW_RE.test(expr) ? expr : `(${expr})`;
        }
        const base = String(x.DATA_TYPE || '').toLowerCase();
        if (NUMERIC_DEFAULT.has(base) && (base !== 'bit' || /^b'[01]*'$/i.test(s) || /^\d+$/.test(s))) {
            return s;
        }
        return quoteString(s);
    }

    function partText(name, subPart, desc) {
        return writeIdent(name) + (subPart ? `(${subPart})` : '') + (desc ? ' DESC' : '');
    }

    /**
     * Loads one table as the designer's model. Ids tie edited items to the original ones.
     * @param {{query: Function, flavor: string}} db
     */
    async function loadTableModel(db, schema, table) {
        const t = await db.query('SELECT ENGINE AS engine, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment, ' +
            'TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [schema, table]);
        if (!t.rows.length) {
            throw new Error(`${schema}.${table} was not found.`);
        }
        const cols = await db.query('SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, ' +
            'COLUMN_COMMENT, COLLATION_NAME, GENERATION_EXPRESSION FROM information_schema.COLUMNS ' +
            'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [schema, table]);
        const stats = await db.query('SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART, INDEX_TYPE, COLLATION, ' +
            'INDEX_COMMENT FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ' +
            'ORDER BY INDEX_NAME, SEQ_IN_INDEX', [schema, table]);
        const fks = await db.query(
            'SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_SCHEMA AS refSchema, ' +
            'k.REFERENCED_TABLE_NAME AS refTable, k.REFERENCED_COLUMN_NAME AS refCol, c.UPDATE_RULE AS onUpdate, ' +
            'c.DELETE_RULE AS onDelete FROM information_schema.KEY_COLUMN_USAGE k ' +
            'JOIN information_schema.REFERENTIAL_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA ' +
            'AND c.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND c.TABLE_NAME = k.TABLE_NAME ' +
            'WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL ' +
            'ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION', [schema, table]);

        const columns = cols.rows.map(x => {
            const extra = String(x.EXTRA || '');
            const generated = /\b(VIRTUAL|STORED|PERSISTENT)\b/i.test(extra);
            const onUpdate = /on update (\w+(?:\(\d*\))?)/i.exec(extra);
            return {
                id: 'c:' + x.COLUMN_NAME,
                name: String(x.COLUMN_NAME),
                type: String(x.COLUMN_TYPE),
                nullable: x.IS_NULLABLE === 'YES',
                defaultSql: generated ? null : defaultSql(db.flavor, x),
                autoIncrement: /auto_increment/i.test(extra),
                onUpdate: onUpdate ? onUpdate[1] : null,
                invisible: /\bINVISIBLE\b/i.test(extra),
                comment: String(x.COLUMN_COMMENT || ''),
                collation: x.COLLATION_NAME ? String(x.COLLATION_NAME) : null,
                generated: generated ? String(x.GENERATION_EXPRESSION || '') : null,
            };
        });
        const byIndex = new Map();
        for (const x of stats.rows) {
            const name = String(x.INDEX_NAME);
            if (!byIndex.has(name)) {
                const type = String(x.INDEX_TYPE || '').toUpperCase();
                byIndex.set(name, {
                    id: 'i:' + name,
                    name,
                    kind: name === 'PRIMARY' ? 'primary' : type === 'FULLTEXT' ? 'fulltext' : type === 'SPATIAL'
                        ? 'spatial' : String(x.NON_UNIQUE) === '0' ? 'unique' : 'index',
                    parts: [],
                    comment: String(x.INDEX_COMMENT || ''),
                    editable: true,
                });
            }
            const ix = byIndex.get(name);
            if (x.COLUMN_NAME == null) {
                ix.editable = false; // functional key part: kept as it is, can only be dropped
                ix.parts.push('(expression)');
            } else {
                ix.parts.push(partText(String(x.COLUMN_NAME), x.SUB_PART, x.COLLATION === 'D'));
            }
        }
        const indexes = [...byIndex.values()].map(ix => ({ ...ix, parts: ix.parts.join(', ') }));
        const byFk = new Map();
        for (const x of fks.rows) {
            const name = String(x.name);
            if (!byFk.has(name)) {
                byFk.set(name, {
                    id: 'f:' + name, name, cols: [], refSchema: String(x.refSchema), refTable: String(x.refTable),
                    refCols: [], onUpdate: String(x.onUpdate || 'RESTRICT'), onDelete: String(x.onDelete || 'RESTRICT'),
                });
            }
            byFk.get(name).cols.push(writeIdent(String(x.col)));
            byFk.get(name).refCols.push(writeIdent(String(x.refCol)));
        }
        const foreignKeys = [...byFk.values()].map(f => ({
            id: f.id, name: f.name, columns: f.cols.join(', '),
            refTable: f.refSchema === schema ? f.refTable : `${f.refSchema}.${f.refTable}`,
            refColumns: f.refCols.join(', '), onUpdate: f.onUpdate, onDelete: f.onDelete,
        }));
        const tr = t.rows[0];
        return {
            schema,
            name: table,
            isNew: false,
            engine: tr.engine ? String(tr.engine) : '',
            collation: tr.collation ? String(tr.collation) : '',
            comment: String(tr.comment || ''),
            columns,
            indexes,
            foreignKeys,
        };
    }

    /** An empty model for New Table. */
    function newTableModel(schema) {
        return {
            schema, name: '', isNew: true, engine: '', collation: '', comment: '',
            columns: [{ id: 'new:1', name: 'id', type: 'int', nullable: false, defaultSql: null, autoIncrement: true,
                onUpdate: null, invisible: false, comment: '', collation: null, generated: null }],
            indexes: [{ id: 'new:2', name: 'PRIMARY', kind: 'primary', parts: 'id', comment: '', editable: true }],
            foreignKeys: [],
        };
    }

    // ------------------------------------------------------------ parsing what the user typed

    /** "a, b(10), `c d` DESC" → [{name, subPart, desc}] or an error text. */
    function parseParts(text, withLength) {
        const out = [];
        for (const raw of String(text || '').split(',')) {
            const s = raw.trim();
            if (!s) {
                continue;
            }
            const m = /^(`(?:[^`]|``)+`|[^\s(`]+)\s*(?:\((\d+)\))?\s*(ASC|DESC)?$/i.exec(s);
            if (!m || (!withLength && (m[2] || m[3]))) {
                return `"${s}" is not a column${withLength ? ' (name, name(length) or name DESC)' : ''}.`;
            }
            const name = m[1].startsWith('`') ? m[1].slice(1, -1).replace(/``/g, '`') : m[1];
            out.push({ name, subPart: m[2] ? Number(m[2]) : null, desc: Boolean(m[3] && /desc/i.test(m[3])) });
        }
        return out.length ? out : 'No columns given.';
    }

    function partsSql(parts) {
        return parts.map(p => quoteIdent(p.name) + (p.subPart ? `(${p.subPart})` : '') + (p.desc ? ' DESC' : ''))
            .join(', ');
    }

    function refTableOf(text, schema) {
        const s = String(text || '').trim();
        const m = /^(?:(`(?:[^`]|``)+`|[^.\s`]+)\.)?(`(?:[^`]|``)+`|[^.\s`]+)$/.exec(s);
        if (!m) {
            return null;
        }
        const un = v => (v && v.startsWith('`') ? v.slice(1, -1).replace(/``/g, '`') : v);
        return { schema: un(m[1]) || schema, table: un(m[2]) };
    }

    // ------------------------------------------------------------ definitions

    /** A column definition; COLLATE only when it differs from the table's collation. */
    function columnDef(c, tableCollation) {
        let s = quoteIdent(c.name) + ' ' + c.type.trim();
        if (c.collation && c.collation !== tableCollation && STRING_TYPES.has(baseType(c.type))) {
            s += ' COLLATE ' + c.collation;
        }
        s += c.nullable ? ' NULL' : ' NOT NULL';
        if (c.defaultSql !== null && c.defaultSql !== undefined && String(c.defaultSql).trim() !== '') {
            s += ' DEFAULT ' + String(c.defaultSql).trim();
        }
        if (c.onUpdate) {
            s += ' ON UPDATE ' + c.onUpdate;
        }
        if (c.autoIncrement) {
            s += ' AUTO_INCREMENT';
        }
        if (c.invisible) {
            s += ' INVISIBLE';
        }
        if (c.comment) {
            s += ' COMMENT ' + quoteString(c.comment);
        }
        return s;
    }

    function indexDef(ix, parts) {
        const comment = ix.comment ? ' COMMENT ' + quoteString(ix.comment) : '';
        if (ix.kind === 'primary') {
            return `PRIMARY KEY (${partsSql(parts)})${comment}`;
        }
        const kinds = { unique: 'UNIQUE INDEX', fulltext: 'FULLTEXT INDEX', spatial: 'SPATIAL INDEX' };
        const kind = kinds[ix.kind] || 'INDEX';
        return `${kind} ${quoteIdent(ix.name)} (${partsSql(parts)})${comment}`;
    }

    function fkDef(fk, cols, ref, refCols) {
        return `CONSTRAINT ${quoteIdent(fk.name)} FOREIGN KEY (${partsSql(cols)}) ` +
            `REFERENCES ${qualify(ref.schema, ref.table)} (${partsSql(refCols)}) ` +
            `ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`;
    }

    const sameColumn = (a, b) => ['type', 'nullable', 'defaultSql', 'autoIncrement', 'onUpdate', 'invisible',
        'comment', 'collation'].every(k => String(a[k] ?? '').trim() === String(b[k] ?? '').trim());
    const sameIndex = (a, b) => a.kind === b.kind && a.name === b.name && a.parts.replace(/\s+/g, '') ===
        b.parts.replace(/\s+/g, '') && (a.comment || '') === (b.comment || '');
    const sameFk = (a, b) => ['name', 'columns', 'refTable', 'refColumns', 'onUpdate', 'onDelete']
        .every(k => String(a[k] || '').replace(/\s+/g, '') === String(b[k] || '').replace(/\s+/g, ''));

    /**
     * Checks an edited model. Returns the parsed parts for indexes and foreign keys, or errors.
     */
    function validate(model, renames = new Map()) {
        const errors = [];
        // an index or foreign key may still name a column by its old name; the server renames it there too
        const rename = parts => parts.map(p => (renames.has(p.name.toLowerCase())
            && !model.columns.some(c => c.name.toLowerCase() === p.name.toLowerCase())
            ? { ...p, name: renames.get(p.name.toLowerCase()) } : p));
        if (!model.name || !model.name.trim()) {
            errors.push('The table needs a name.');
        }
        const names = new Set();
        for (const c of model.columns) {
            if (!c.name || !c.name.trim()) {
                errors.push('A column has no name.');
            } else if (names.has(c.name.toLowerCase())) {
                errors.push(`Column ${c.name} appears twice.`);
            }
            names.add((c.name || '').toLowerCase());
            if (!c.generated && !/^[a-z]/i.test(String(c.type || '').trim())) {
                errors.push(`Column ${c.name || '(no name)'} needs a type.`);
            }
        }
        if (!model.columns.length) {
            errors.push('A table needs at least one column.');
        }
        const parsed = new Map();
        const ixNames = new Set();
        for (const ix of model.indexes) {
            if (!INDEX_KINDS.includes(ix.kind)) {
                errors.push(`Index ${ix.name}: unknown kind ${ix.kind}.`);
                continue;
            }
            if (ix.kind !== 'primary' && !String(ix.name || '').trim()) {
                errors.push('An index has no name.');
            }
            const key = ix.kind === 'primary' ? 'PRIMARY' : String(ix.name).toLowerCase();
            if (ixNames.has(key)) {
                errors.push(ix.kind === 'primary' ? 'There is more than one primary key.'
                    : `Index ${ix.name} appears twice.`);
            }
            ixNames.add(key);
            if (ix.editable === false) {
                continue;
            }
            let parts = parseParts(ix.parts, true);
            if (typeof parts === 'string') {
                errors.push(`Index ${ix.name}: ${parts}`);
                continue;
            }
            parts = rename(parts);
            for (const p of parts) {
                if (!names.has(p.name.toLowerCase())) {
                    errors.push(`Index ${ix.name}: there is no column ${p.name}.`);
                }
            }
            parsed.set(ix.id, parts);
        }
        for (const fk of model.foreignKeys) {
            if (!String(fk.name || '').trim()) {
                errors.push('A foreign key has no name.');
                continue;
            }
            let cols = parseParts(fk.columns, false);
            let refCols = parseParts(fk.refColumns, false);
            const ref = refTableOf(fk.refTable, model.schema);
            if (typeof cols === 'string' || typeof refCols === 'string') {
                errors.push(`Foreign key ${fk.name}: ${typeof cols === 'string' ? cols : refCols}`);
                continue;
            }
            cols = rename(cols);
            if (ref && ref.schema === model.schema && ref.table === model.name) {
                refCols = rename(refCols);
            }
            if (!ref) {
                errors.push(`Foreign key ${fk.name}: "${fk.refTable}" is not a table name.`);
                continue;
            }
            if (cols.length !== refCols.length) {
                errors.push(`Foreign key ${fk.name}: ${cols.length} column(s) cannot reference ${refCols.length}.`);
                continue;
            }
            for (const p of cols) {
                if (!names.has(p.name.toLowerCase())) {
                    errors.push(`Foreign key ${fk.name}: there is no column ${p.name}.`);
                }
            }
            for (const rule of [fk.onUpdate, fk.onDelete]) {
                if (!FK_RULES.includes(rule)) {
                    errors.push(`Foreign key ${fk.name}: unknown rule ${rule}.`);
                }
            }
            parsed.set(fk.id, { cols, refCols, ref });
        }
        return { errors, parsed };
    }

    function tableOptions(orig, model) {
        const out = [];
        if (model.engine && model.engine !== (orig ? orig.engine : '')) {
            out.push('ENGINE = ' + model.engine.trim());
        }
        if (model.collation && model.collation !== (orig ? orig.collation : '')) {
            out.push('COLLATE = ' + model.collation.trim());
        }
        if ((model.comment || '') !== (orig ? orig.comment || '' : '')) {
            out.push('COMMENT = ' + quoteString(model.comment || ''));
        }
        return out;
    }

    /**
     * Statements that turn `orig` into `model` (or create `model` when it is new).
     * @returns {{statements: {sql: string}[], errors: string[]}}
     */
    function designStatements(orig, model) {
        const renames = new Map();
        for (const o of orig ? orig.columns : []) {
            const now = model.columns.find(c => c.id === o.id);
            if (now && now.name !== o.name) {
                renames.set(o.name.toLowerCase(), now.name);
            }
        }
        const { errors, parsed } = validate(model, renames);
        if (errors.length) {
            return { statements: [], errors };
        }
        const schema = model.schema;
        if (model.isNew) {
            const lines = model.columns.map(c => columnDef(c, model.collation));
            for (const ix of model.indexes) {
                lines.push(indexDef(ix, parsed.get(ix.id)));
            }
            for (const fk of model.foreignKeys) {
                const p = parsed.get(fk.id);
                lines.push(fkDef(fk, p.cols, p.ref, p.refCols));
            }
            const opts = tableOptions(null, model);
            return {
                statements: [{ sql: `CREATE TABLE ${qualify(schema, model.name.trim())} (\n    ` +
                    lines.join(',\n    ') + '\n)' + (opts.length ? ' ' + opts.join(' ') : '') }],
                errors: [],
            };
        }

        const statements = [];
        const target = qualify(schema, orig.name);
        const origCols = new Map(orig.columns.map(c => [c.id, c]));
        const origIx = new Map(orig.indexes.map(i => [i.id, i]));
        const origFk = new Map(orig.foreignKeys.map(f => [f.id, f]));
        const keptIds = new Set([...model.columns, ...model.indexes, ...model.foreignKeys].map(x => x.id));

        // foreign keys go first (dropped) and last (added), so the columns and indexes between can change
        const dropFks = orig.foreignKeys.filter(f => !keptIds.has(f.id) ||
            !sameFk(f, model.foreignKeys.find(m => m.id === f.id)));
        if (dropFks.length) {
            statements.push({ sql: `ALTER TABLE ${target}\n    ` +
                dropFks.map(f => `DROP FOREIGN KEY ${quoteIdent(f.name)}`).join(',\n    ') });
        }

        const clauses = [];
        for (const ix of orig.indexes) {
            const now = model.indexes.find(m => m.id === ix.id);
            if (!now || (!sameIndex(ix, now) && !onlyRenamed(ix, now))) {
                clauses.push(ix.kind === 'primary' ? 'DROP PRIMARY KEY' : `DROP INDEX ${quoteIdent(ix.name)}`);
            }
        }
        for (const c of orig.columns) {
            if (!keptIds.has(c.id)) {
                clauses.push(`DROP COLUMN ${quoteIdent(c.name)}`);
            }
        }
        let prev = null;
        for (const c of model.columns) {
            const o = origCols.get(c.id);
            if (!o) {
                const place = prev ? 'AFTER ' + quoteIdent(prev) : 'FIRST';
                clauses.push(`ADD COLUMN ${columnDef(c, orig.collation)} ${place}`);
            } else if (o.generated) {
                if (!sameColumn(o, c)) {
                    return { statements: [], errors: [`${o.name} is a generated column; change it in a console.`] };
                }
                if (c.name !== o.name) {
                    clauses.push(`RENAME COLUMN ${quoteIdent(o.name)} TO ${quoteIdent(c.name)}`);
                }
            } else if (!sameColumn(o, c)) {
                // when the table collation changes too, a column without COLLATE would take the new one
                const same = (model.collation || orig.collation) === orig.collation;
                const def = columnDef(c, same ? orig.collation : null);
                clauses.push(c.name === o.name ? `MODIFY COLUMN ${def}`
                    : `CHANGE COLUMN ${quoteIdent(o.name)} ${def}`);
            } else if (c.name !== o.name) {
                clauses.push(`RENAME COLUMN ${quoteIdent(o.name)} TO ${quoteIdent(c.name)}`);
            }
            prev = c.name;
        }
        for (const ix of model.indexes) {
            const o = origIx.get(ix.id);
            if (o && sameIndex(o, ix)) {
                continue;
            }
            if (o && onlyRenamed(o, ix)) {
                clauses.push(`RENAME INDEX ${quoteIdent(o.name)} TO ${quoteIdent(ix.name)}`);
                continue;
            }
            if (ix.editable === false) {
                return { statements: [], errors: [`Index ${ix.name} has an expression; change it in a console.`] };
            }
            clauses.push('ADD ' + indexDef(ix, parsed.get(ix.id)));
        }
        clauses.push(...tableOptions(orig, model));
        if (model.name.trim() !== orig.name) {
            clauses.push('RENAME TO ' + qualify(schema, model.name.trim()));
        }
        if (clauses.length) {
            statements.push({ sql: `ALTER TABLE ${target}\n    ` + clauses.join(',\n    ') });
        }

        const addFks = model.foreignKeys.filter(f => !origFk.has(f.id) || !sameFk(origFk.get(f.id), f));
        if (addFks.length) {
            const now = qualify(schema, model.name.trim());
            statements.push({ sql: `ALTER TABLE ${now}\n    ` + addFks.map(f => {
                const p = parsed.get(f.id);
                return 'ADD ' + fkDef(f, p.cols, p.ref, p.refCols);
            }).join(',\n    ') });
        }
        return { statements, errors: [] };
    }

    function onlyRenamed(a, b) {
        return a.kind !== 'primary' && a.name !== b.name && sameIndex({ ...a, name: b.name }, b);
    }

    // ------------------------------------------------------------ explorer actions

    const DROP_KINDS = { schema: 'DATABASE', table: 'TABLE', view: 'VIEW', procedure: 'PROCEDURE',
        function: 'FUNCTION', trigger: 'TRIGGER', event: 'EVENT' };

    function dropStatement(kind, schema, name) {
        const what = DROP_KINDS[kind];
        if (!what) {
            throw new Error(`Cannot drop a ${kind}.`);
        }
        return kind === 'schema' ? `DROP DATABASE ${quoteIdent(schema)}` : `DROP ${what} ${qualify(schema, name)}`;
    }

    function truncateStatement(schema, table) {
        return `TRUNCATE TABLE ${qualify(schema, table)}`;
    }

    return {
        loadTableModel, newTableModel, designStatements, dropStatement, truncateStatement, columnDef,
        fkRules: FK_RULES, indexKinds: INDEX_KINDS,
    };
};
