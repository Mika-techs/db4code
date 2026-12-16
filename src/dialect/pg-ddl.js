'use strict';
// PostgreSQL DDL: table DDL put together from the catalog, the designer's table model and the statements that apply
// an edited model, DROP / TRUNCATE for the explorer. Loaded by pg.js, which passes its quoting helpers in. Mirrors
// mysql-ddl.js: same model shape and exports, without MySQL's options (engine, charset, auto_increment, …) and with
// identity columns, index methods and comments as separate COMMENT ON statements.

const FK_RULES = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];
const INDEX_KINDS = ['primary', 'unique', 'index'];
const INDEX_METHODS = ['btree', 'hash', 'gist', 'gin', 'spgist', 'brin'];
const IDENTITY = ['ALWAYS', 'BY DEFAULT'];
const RULE_OF = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };

// What the designer webview shows: no engine or table collation, identity instead of auto-increment, index methods,
// no prefix lengths in index columns.
const DESIGNER_FEATURES = {
    engine: false,
    tableCollation: false,
    autoIncrement: false,
    identity: IDENTITY,
    indexMethods: INDEX_METHODS,
    indexComment: true,
    indexLengths: false,
    typePlaceholder: 'varchar(100)',
    defaultHint: "SQL: 0, 'text', NULL, now()",
};

module.exports = function ddl({ quoteIdent, quoteString, qualify, writeIdent, routineRef }) {
    const isTrue = v => v === true || v === 'true' || v === 't';
    const json = v => (v == null ? [] : JSON.parse(v));

    // ------------------------------------------------------------ catalog

    /** The table's row in pg_class, or an error naming it. */
    async function tableRow(db, schema, table) {
        const r = await db.query(
            'SELECT c.oid::text AS oid, c.relkind AS kind, c.relpersistence AS persistence, ' +
            'c.relispartition AS "isPartition", obj_description(c.oid, \'pg_class\') AS comment, ' +
            "array_to_string(c.reloptions, ', ') AS options, " +
            "CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS \"partKey\", " +
            'CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) END AS bound, ' +
            '(SELECT pn.nspname FROM pg_inherits h JOIN pg_class pc ON pc.oid = h.inhparent ' +
            'JOIN pg_namespace pn ON pn.oid = pc.relnamespace WHERE h.inhrelid = c.oid LIMIT 1) AS "parentSchema", ' +
            '(SELECT pc.relname FROM pg_inherits h JOIN pg_class pc ON pc.oid = h.inhparent ' +
            'WHERE h.inhrelid = c.oid LIMIT 1) AS "parentName", ' +
            "quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS \"serverQualified\", " +
            'quote_ident(c.relname) AS "serverPlain" ' +
            'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ' +
            "WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')", [schema, table]);
        if (!r.rows.length) {
            throw new Error(`${schema}.${table} was not found.`);
        }
        return r.rows[0];
    }

    async function columnRows(db, oid) {
        return (await db.query(
            'SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull", ' +
            'pg_get_expr(d.adbin, d.adrelid) AS def, a.attidentity AS identity, a.attgenerated AS generated, ' +
            'col_description(a.attrelid, a.attnum) AS comment, ' +
            'CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation THEN ' +
            "CASE WHEN cn.nspname = 'pg_catalog' THEN quote_ident(co.collname) " +
            "ELSE quote_ident(cn.nspname) || '.' || quote_ident(co.collname) END END AS collation " +
            'FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid ' +
            'LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum ' +
            'LEFT JOIN pg_collation co ON co.oid = a.attcollation ' +
            'LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace ' +
            'WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum', [oid])).rows;
    }

    /** Indexes with their key columns; `contype` is p / u / x when the index backs a constraint. */
    async function indexRows(db, oid) {
        return (await db.query(
            'SELECT ic.relname AS name, i.indisprimary AS "isPrimary", i.indisunique AS "isUnique", ' +
            'am.amname AS method, pg_get_indexdef(i.indexrelid) AS def, ' +
            "obj_description(i.indexrelid, 'pg_class') AS comment, " +
            '(i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR i.indnkeyatts <> i.indnatts) AS complex, ' +
            '(SELECT co.contype FROM pg_constraint co WHERE co.conindid = i.indexrelid AND ' +
            "co.conrelid = i.indrelid AND co.contype IN ('p', 'u', 'x') LIMIT 1) AS contype, " +
            'EXISTS (SELECT 1 FROM pg_inherits h WHERE h.inhrelid = i.indexrelid) AS inherited, ' +
            "(SELECT json_agg(json_build_object('col', a.attname, 'opt', i.indoption[k.n - 1], " +
            "'dflt', oc.opcdefault) ORDER BY k.n) " +
            'FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, n) ' +
            'LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum > 0 ' +
            'LEFT JOIN pg_opclass oc ON oc.oid = i.indclass[k.n - 1] ' +
            'WHERE k.n <= i.indnkeyatts)::text AS parts ' +
            'FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_am am ON am.oid = ic.relam ' +
            'WHERE i.indrelid = $1::oid ORDER BY i.indisprimary DESC, ic.relname', [oid])).rows;
    }

    /** Constraints shown in the DDL (not-null constraints of PostgreSQL 18 are part of the columns). */
    async function constraintRows(db, oid, types) {
        return (await db.query(
            'SELECT co.conname AS name, co.contype AS type, pg_get_constraintdef(co.oid, true) AS def, ' +
            'co.conislocal AS local, rn.nspname AS "refSchema", rc.relname AS "refTable", ' +
            "quote_ident(rn.nspname) || '.' || quote_ident(rc.relname) AS \"refQualified\", " +
            'quote_ident(rc.relname) AS "refPlain" ' +
            'FROM pg_constraint co LEFT JOIN pg_class rc ON rc.oid = co.confrelid ' +
            'LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace ' +
            'WHERE co.conrelid = $1::oid AND co.contype = ANY($2::"char"[]) ' +
            "ORDER BY CASE co.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'x' THEN 2 WHEN 'c' THEN 3 ELSE 4 END, " +
            'co.conname', [oid, '{' + types.join(',') + '}'])).rows;
    }

    /**
     * The server names a referenced table with its schema only when that schema is not on the search path; the DDL
     * always names it with its schema, so it does not depend on the connection's search path.
     */
    function constraintSql(x) {
        const def = String(x.def);
        if (x.type !== 'f' || !x.refTable) {
            return def;
        }
        const at = def.indexOf('REFERENCES ') + 'REFERENCES '.length;
        const rest = def.slice(at);
        for (const form of [x.refQualified, x.refPlain]) {
            if (rest.startsWith(form + '(') || rest.startsWith(form + ' (')) {
                return def.slice(0, at) + qualify(x.refSchema, x.refTable) + rest.slice(form.length);
            }
        }
        return def;
    }

    /** pg_get_indexdef with the table named as the caller names it. */
    function indexSql(def, t, schema, table) {
        const on = def.indexOf(' ON ');
        if (on < 0) {
            return def;
        }
        let at = on + 4;
        if (def.startsWith('ONLY ', at)) {
            at += 5;
        }
        for (const form of [t.serverQualified, t.serverPlain]) {
            if (def.startsWith(form + ' ', at)) {
                return def.slice(0, at) + qualify(schema, table) + def.slice(at + form.length);
            }
        }
        return def;
    }

    /** One column of CREATE TABLE as the catalog describes it. */
    function catalogColumnSql(x) {
        let s = quoteIdent(x.name) + ' ' + x.type;
        if (x.collation) {
            s += ' COLLATE ' + x.collation;
        }
        if (x.generated === 's') {
            s += ` GENERATED ALWAYS AS (${x.def}) STORED`;
        } else if (x.def != null) {
            s += ' DEFAULT ' + x.def;
        }
        if (x.identity === 'a' || x.identity === 'd') {
            s += ` GENERATED ${x.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`;
        }
        if (isTrue(x.notNull)) {
            s += ' NOT NULL';
        }
        return s;
    }

    /**
     * CREATE TABLE with constraints, partition key, the indexes that back no constraint and the comments. Every
     * statement ends with ';' (the dump writes them as they are).
     * @param {{foreignKeys?: boolean}} [opts]  foreignKeys false leaves the foreign keys out (see foreignKeysDdl)
     */
    async function tableDdl(db, schema, table, opts = { foreignKeys: true }) {
        const withFks = !opts || opts.foreignKeys !== false;
        const t = await tableRow(db, schema, table);
        const partition = isTrue(t.isPartition);
        const name = qualify(schema, table);
        const cols = await columnRows(db, t.oid);
        const cons = (await constraintRows(db, t.oid, withFks ? ['p', 'u', 'x', 'c', 'f'] : ['p', 'u', 'x', 'c']))
            // a partition gets its parent's constraints when it is attached
            .filter(x => !partition || isTrue(x.local));
        const out = [];
        const unlogged = t.persistence === 'u' ? 'UNLOGGED ' : '';
        let head;
        if (partition && t.parentName) {
            head = `CREATE ${unlogged}TABLE ${name} PARTITION OF ${qualify(t.parentSchema, t.parentName)}`;
            if (cons.length) {
                head += ' (\n' + cons.map(x => `    CONSTRAINT ${quoteIdent(x.name)} ${constraintSql(x)}`)
                    .join(',\n') + '\n)';
            }
            head += '\n' + t.bound;
        } else {
            const lines = cols.map(x => '    ' + catalogColumnSql(x));
            for (const x of cons) {
                lines.push(`    CONSTRAINT ${quoteIdent(x.name)} ${constraintSql(x)}`);
            }
            head = `CREATE ${unlogged}TABLE ${name} (\n${lines.join(',\n')}\n)`;
        }
        if (t.partKey) {
            head += ' PARTITION BY ' + t.partKey;
        }
        if (t.options) {
            head += ` WITH (${t.options})`;
        }
        out.push(head + ';');

        const indexes = await indexRows(db, t.oid);
        const own = indexes.filter(x => !x.contype && !(partition && isTrue(x.inherited)));
        if (own.length) {
            out.push(own.map(x => indexSql(String(x.def), t, schema, table) + ';').join('\n'));
        }
        const comments = [];
        if (t.comment != null) {
            comments.push(`COMMENT ON TABLE ${name} IS ${quoteString(t.comment)};`);
        }
        for (const x of cols) {
            if (x.comment != null) {
                comments.push(`COMMENT ON COLUMN ${name}.${quoteIdent(x.name)} IS ${quoteString(x.comment)};`);
            }
        }
        for (const x of indexes) {
            if (x.comment != null && !(partition && isTrue(x.inherited))) {
                comments.push(`COMMENT ON INDEX ${qualify(schema, x.name)} IS ${quoteString(x.comment)};`);
            }
        }
        if (comments.length) {
            out.push(comments.join('\n'));
        }
        return out.join('\n\n');
    }

    /** `ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY …;` lines of a table, '' when it has none. */
    async function foreignKeysDdl(db, schema, table) {
        const t = await tableRow(db, schema, table);
        const fks = (await constraintRows(db, t.oid, ['f'])).filter(x => !isTrue(t.isPartition) || isTrue(x.local));
        return fks.map(x => `ALTER TABLE ${qualify(schema, table)} ADD CONSTRAINT ${quoteIdent(x.name)} ` +
            `${constraintSql(x)};`).join('\n');
    }

    // ------------------------------------------------------------ designer model

    /** A table reference as the designer shows it: `table`, or `schema.table` in another schema. */
    function refText(refSchema, refTable, schema) {
        return refSchema === schema ? writeIdent(refTable) : `${writeIdent(refSchema)}.${writeIdent(refTable)}`;
    }

    /** Index parts as the designer shows them, and whether the designer can change the index. */
    function indexParts(x) {
        const parts = json(x.parts);
        let editable = !isTrue(x.complex);
        const out = [];
        for (const p of parts) {
            const opt = Number(p.opt) || 0;
            const desc = (opt & 1) === 1;
            // DESC sorts NULLs first by default, ASC last; anything else has to be written out
            const plainNulls = desc === ((opt & 2) === 2);
            if (p.col == null || !plainNulls || p.dflt === false) {
                editable = false;
            }
            if (p.col != null) {
                out.push(writeIdent(p.col) + (desc ? ' DESC' : ''));
            }
        }
        if (!editable) {
            // shown as the server writes it; the designer only renames or drops such an index
            const def = String(x.def);
            const using = def.indexOf(' USING ');
            return { parts: using < 0 ? def : def.slice(using + 7).replace(/^\w+\s*/, ''), editable };
        }
        return { parts: out.join(', '), editable };
    }

    /**
     * Loads one table as the designer's model. Ids tie edited items to the original ones.
     * @param {{query: Function}} db
     */
    async function loadTableModel(db, schema, table) {
        const t = await tableRow(db, schema, table);
        const cols = await columnRows(db, t.oid);
        const ixs = await indexRows(db, t.oid);
        const fks = await db.query(
            'SELECT co.conname AS name, co.confupdtype AS upd, co.confdeltype AS del, co.confmatchtype AS match, ' +
            'co.condeferrable AS deferrable, co.condeferred AS deferred, rn.nspname AS "refSchema", ' +
            'rc.relname AS "refTable", ' +
            '(SELECT json_agg(a.attname ORDER BY k.n) FROM unnest(co.conkey) WITH ORDINALITY AS k(attnum, n) ' +
            'JOIN pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum)::text AS cols, ' +
            '(SELECT json_agg(a.attname ORDER BY k.n) FROM unnest(co.confkey) WITH ORDINALITY AS k(attnum, n) ' +
            'JOIN pg_attribute a ON a.attrelid = co.confrelid AND a.attnum = k.attnum)::text AS "refCols" ' +
            'FROM pg_constraint co JOIN pg_class rc ON rc.oid = co.confrelid ' +
            'JOIN pg_namespace rn ON rn.oid = rc.relnamespace ' +
            "WHERE co.conrelid = $1::oid AND co.contype = 'f' ORDER BY co.conname", [t.oid]);

        const columns = cols.map(x => {
            const generated = x.generated === 's';
            return {
                id: 'c:' + x.name,
                name: String(x.name),
                type: String(x.type),
                nullable: !isTrue(x.notNull),
                defaultSql: generated || x.def == null ? null : String(x.def),
                identity: x.identity === 'a' ? 'ALWAYS' : x.identity === 'd' ? 'BY DEFAULT' : null,
                comment: x.comment == null ? '' : String(x.comment),
                collation: x.collation ? String(x.collation) : null,
                generated: generated ? String(x.def) : null,
            };
        });
        const indexes = ixs.filter(x => x.contype !== 'x').map(x => {
            const { parts, editable } = indexParts(x);
            return {
                id: 'i:' + x.name,
                name: String(x.name),
                kind: isTrue(x.isPrimary) ? 'primary' : isTrue(x.isUnique) ? 'unique' : 'index',
                parts,
                method: String(x.method),
                comment: x.comment == null ? '' : String(x.comment),
                editable,
                constraint: Boolean(x.contype),
            };
        });
        const foreignKeys = fks.rows.map(x => {
            const options = [];
            if (x.match === 'f') {
                options.push('MATCH FULL');
            }
            if (isTrue(x.deferrable)) {
                options.push(isTrue(x.deferred) ? 'DEFERRABLE INITIALLY DEFERRED' : 'DEFERRABLE');
            }
            return {
                id: 'f:' + x.name,
                name: String(x.name),
                columns: json(x.cols).map(writeIdent).join(', '),
                refTable: refText(String(x.refSchema), String(x.refTable), schema),
                refColumns: json(x.refCols).map(writeIdent).join(', '),
                onUpdate: RULE_OF[x.upd] || 'NO ACTION',
                onDelete: RULE_OF[x.del] || 'NO ACTION',
                options: options.join(' '),
            };
        });
        return {
            schema,
            name: table,
            isNew: false,
            engine: '',
            collation: '',
            comment: t.comment == null ? '' : String(t.comment),
            columns,
            indexes,
            foreignKeys,
        };
    }

    /** An empty model for New Table. */
    function newTableModel(schema) {
        return {
            schema, name: '', isNew: true, engine: '', collation: '', comment: '',
            columns: [{ id: 'new:1', name: 'id', type: 'integer', nullable: false, defaultSql: null,
                identity: 'BY DEFAULT', comment: '', collation: null, generated: null }],
            indexes: [{ id: 'new:2', name: '', kind: 'primary', parts: 'id', method: 'btree', comment: '',
                editable: true }],
            foreignKeys: [],
        };
    }

    // ------------------------------------------------------------ parsing what the user typed

    const unquote = v => (v.startsWith('"') ? v.slice(1, -1).replace(/""/g, '"') : v);

    /** 'a, "B c" DESC' → [{name, desc, quoted}] or an error text. */
    function parseParts(text, withOrder) {
        const out = [];
        for (const raw of String(text || '').split(',')) {
            const s = raw.trim();
            if (!s) {
                continue;
            }
            const m = /^("(?:[^"]|"")+"|[^\s("]+)\s*(ASC|DESC)?$/i.exec(s);
            if (!m || (!withOrder && m[2])) {
                return `"${s}" is not a column${withOrder ? ' (name or name DESC)' : ''}.`;
            }
            out.push({ name: unquote(m[1]), quoted: m[1].startsWith('"'), desc: Boolean(m[2] && /desc/i.test(m[2])) });
        }
        return out.length ? out : 'No columns given.';
    }

    function partsSql(parts) {
        return parts.map(p => quoteIdent(p.name) + (p.desc ? ' DESC' : '')).join(', ');
    }

    function refTableOf(text, schema) {
        const s = String(text || '').trim();
        const m = /^(?:("(?:[^"]|"")+"|[^."\s]+)\.)?("(?:[^"]|"")+"|[^."\s]+)$/.exec(s);
        if (!m) {
            return null;
        }
        return { schema: m[1] ? unquote(m[1]) : schema, table: unquote(m[2]) };
    }

    // ------------------------------------------------------------ definitions

    const hasText = v => v !== null && v !== undefined && String(v).trim() !== '';

    /** A column definition for CREATE TABLE / ADD COLUMN. */
    function columnDef(c) {
        let s = quoteIdent(c.name) + ' ' + String(c.type).trim();
        if (c.collation) {
            s += ' COLLATE ' + c.collation;
        }
        if (c.generated) {
            s += ` GENERATED ALWAYS AS (${c.generated}) STORED`;
        } else if (hasText(c.defaultSql)) {
            s += ' DEFAULT ' + String(c.defaultSql).trim();
        }
        if (c.identity) {
            s += ` GENERATED ${c.identity} AS IDENTITY`;
        }
        if (!c.nullable) {
            s += ' NOT NULL';
        }
        return s;
    }

    const methodOf = ix => (ix.method || 'btree').toLowerCase();

    /** A UNIQUE constraint unless the index was a plain unique index, or sorts or uses a method a constraint lacks. */
    const asConstraint = (ix, orig, parts) => ix.kind === 'primary' || (ix.kind === 'unique' &&
        (orig && orig.kind === ix.kind ? orig.constraint !== false : true) && methodOf(ix) === 'btree' &&
        !parts.some(p => p.desc));

    /** Table constraint text for a primary key or unique index; null when it has to be a CREATE INDEX. */
    function constraintDef(ix, orig, parts) {
        if (!asConstraint(ix, orig, parts)) {
            return null;
        }
        if (ix.kind === 'primary') {
            // a new primary key gets the server's name (table_pkey); a changed one keeps its name
            const name = orig && orig.kind === 'primary' ? orig.name : '';
            return (name ? `CONSTRAINT ${quoteIdent(name)} ` : '') + `PRIMARY KEY (${partsSql(parts)})`;
        }
        return `CONSTRAINT ${quoteIdent(ix.name)} UNIQUE (${partsSql(parts)})`;
    }

    function createIndexSql(ix, schema, table, parts) {
        const method = methodOf(ix);
        return `CREATE ${ix.kind === 'unique' ? 'UNIQUE ' : ''}INDEX ${quoteIdent(ix.name)} ON ` +
            `${qualify(schema, table)}${method === 'btree' ? '' : ' USING ' + method} (${partsSql(parts)})`;
    }

    function fkDef(fk, cols, ref, refCols) {
        return `CONSTRAINT ${quoteIdent(fk.name)} FOREIGN KEY (${partsSql(cols)}) ` +
            `REFERENCES ${qualify(ref.schema, ref.table)} (${partsSql(refCols)})` +
            (/MATCH FULL/i.test(fk.options || '') ? ' MATCH FULL' : '') +
            ` ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}` +
            (/DEFERRABLE INITIALLY DEFERRED/i.test(fk.options || '') ? ' DEFERRABLE INITIALLY DEFERRED'
                : /DEFERRABLE/i.test(fk.options || '') ? ' DEFERRABLE' : '');
    }

    const norm = v => String(v ?? '').trim();
    const sameColumn = (a, b) => ['type', 'nullable', 'defaultSql', 'identity', 'comment', 'collation', 'generated']
        .every(k => norm(a[k]) === norm(b[k]));
    const sameIndex = (a, b) => a.kind === b.kind && a.name === b.name && methodOf(a) === methodOf(b) &&
        a.parts.replace(/\s+/g, '') === b.parts.replace(/\s+/g, '');
    const sameFk = (a, b) => ['name', 'columns', 'refTable', 'refColumns', 'onUpdate', 'onDelete']
        .every(k => String(a[k] || '').replace(/\s+/g, '') === String(b[k] || '').replace(/\s+/g, ''));
    const onlyRenamed = (a, b) => a.kind !== 'primary' && a.name !== b.name && sameIndex({ ...a, name: b.name }, b);

    /**
     * Checks an edited model. Returns the parsed parts for indexes and foreign keys, or errors.
     */
    function validate(model, renames = new Map()) {
        const errors = [];
        const names = new Map(); // exact name -> name
        for (const c of model.columns) {
            if (!c.name || !c.name.trim()) {
                errors.push('A column has no name.');
            } else if (names.has(c.name)) {
                errors.push(`Column ${c.name} appears twice.`);
            }
            names.set(c.name, c.name);
            if (!c.generated && !/^[a-z_"]/i.test(String(c.type || '').trim())) {
                errors.push(`Column ${c.name || '(no name)'} needs a type.`);
            }
            if (c.identity && !IDENTITY.includes(c.identity)) {
                errors.push(`Column ${c.name}: unknown identity ${c.identity}.`);
            } else if (c.identity && !c.generated) {
                if (c.nullable) {
                    errors.push(`Column ${c.name}: an identity column must be NOT NULL.`);
                }
                if (hasText(c.defaultSql)) {
                    errors.push(`Column ${c.name}: an identity column cannot have a default.`);
                }
            }
        }
        if (!model.columns.length) {
            errors.push('A table needs at least one column.');
        }
        // an unquoted name finds its column regardless of case, as long as that is unambiguous
        const resolve = p => {
            if (names.has(p.name)) {
                return p;
            }
            if (renames.has(p.name)) {
                return { ...p, name: renames.get(p.name) };
            }
            if (!p.quoted) {
                const hits = [...names.keys()].filter(n => n.toLowerCase() === p.name.toLowerCase());
                if (hits.length === 1) {
                    return { ...p, name: hits[0] };
                }
            }
            return null;
        };
        const resolveAll = (parts, what) => {
            const out = [];
            for (const p of parts) {
                const r = resolve(p);
                if (!r) {
                    errors.push(`${what}: there is no column ${p.name}.`);
                } else {
                    out.push(r);
                }
            }
            return out;
        };
        if (!model.name || !model.name.trim()) {
            errors.push('The table needs a name.');
        }
        const parsed = new Map();
        const ixNames = new Set();
        let primaries = 0;
        for (const ix of model.indexes) {
            if (!INDEX_KINDS.includes(ix.kind)) {
                errors.push(`Index ${ix.name}: unknown kind ${ix.kind}.`);
                continue;
            }
            if (!INDEX_METHODS.includes(methodOf(ix))) {
                errors.push(`Index ${ix.name}: unknown method ${ix.method}.`);
                continue;
            }
            if (ix.kind === 'primary') {
                if (++primaries > 1) {
                    errors.push('There is more than one primary key.');
                }
            } else if (!String(ix.name || '').trim()) {
                errors.push('An index has no name.');
            } else if (ixNames.has(ix.name)) {
                errors.push(`Index ${ix.name} appears twice.`);
            }
            if (ix.name) {
                ixNames.add(ix.name);
            }
            if (ix.editable === false) {
                continue;
            }
            const parts = parseParts(ix.parts, true);
            if (typeof parts === 'string') {
                errors.push(`Index ${ix.name || 'PRIMARY KEY'}: ${parts}`);
                continue;
            }
            if (ix.kind === 'primary' && parts.some(p => p.desc)) {
                errors.push('A primary key cannot sort DESC.');
                continue;
            }
            parsed.set(ix.id, resolveAll(parts, `Index ${ix.name || 'PRIMARY KEY'}`));
        }
        for (const fk of model.foreignKeys) {
            if (!String(fk.name || '').trim()) {
                errors.push('A foreign key has no name.');
                continue;
            }
            const cols = parseParts(fk.columns, false);
            let refCols = parseParts(fk.refColumns, false);
            const ref = refTableOf(fk.refTable, model.schema);
            if (typeof cols === 'string' || typeof refCols === 'string') {
                errors.push(`Foreign key ${fk.name}: ${typeof cols === 'string' ? cols : refCols}`);
                continue;
            }
            if (!ref) {
                errors.push(`Foreign key ${fk.name}: "${fk.refTable}" is not a table name.`);
                continue;
            }
            if (cols.length !== refCols.length) {
                errors.push(`Foreign key ${fk.name}: ${cols.length} column(s) cannot reference ${refCols.length}.`);
                continue;
            }
            const own = resolveAll(cols, `Foreign key ${fk.name}`);
            if (ref.schema === model.schema && (ref.table === model.name || ref.table === model.origName)) {
                refCols = resolveAll(refCols, `Foreign key ${fk.name}`);
                ref.table = model.name;
            }
            for (const rule of [fk.onUpdate, fk.onDelete]) {
                if (!FK_RULES.includes(rule)) {
                    errors.push(`Foreign key ${fk.name}: unknown rule ${rule}.`);
                }
            }
            parsed.set(fk.id, { cols: own, refCols, ref });
        }
        return { errors, parsed };
    }

    /**
     * Statements that turn `orig` into `model` (or create `model` when it is new). PostgreSQL cannot rename inside a
     * list of ALTER TABLE actions, and comments and indexes are statements of their own, so this gives more, smaller
     * statements than MySQL; the designer runs them in one transaction.
     * @returns {{statements: {sql: string}[], errors: string[]}}
     */
    function designStatements(orig, model) {
        const renames = new Map();
        for (const o of orig ? orig.columns : []) {
            const now = model.columns.find(c => c.id === o.id);
            if (now && now.name !== o.name) {
                renames.set(o.name, now.name);
            }
        }
        const { errors, parsed } = validate({ ...model, origName: orig ? orig.name : null }, renames);
        if (errors.length) {
            return { statements: [], errors };
        }
        const schema = model.schema;
        const newName = model.name.trim();
        const statements = [];
        const add = sql => statements.push({ sql });
        const comment = (what, text) => add(`COMMENT ON ${what} IS ${text ? quoteString(text) : 'NULL'}`);

        if (model.isNew) {
            for (const c of model.columns) {
                if (c.generated) {
                    return { statements: [], errors: [`${c.name}: generated columns are made in a console.`] };
                }
            }
            const lines = model.columns.map(c => columnDef(c));
            const later = [];
            for (const ix of model.indexes) {
                const def = constraintDef(ix, null, parsed.get(ix.id));
                if (def) {
                    lines.push(def);
                } else {
                    later.push(createIndexSql(ix, schema, newName, parsed.get(ix.id)));
                }
            }
            for (const fk of model.foreignKeys) {
                const p = parsed.get(fk.id);
                lines.push(fkDef(fk, p.cols, p.ref, p.refCols));
            }
            const table = qualify(schema, newName);
            add(`CREATE TABLE ${table} (\n    ${lines.join(',\n    ')}\n)`);
            later.forEach(add);
            if (model.comment) {
                comment(`TABLE ${table}`, model.comment);
            }
            for (const c of model.columns) {
                if (c.comment) {
                    comment(`COLUMN ${table}.${quoteIdent(c.name)}`, c.comment);
                }
            }
            for (const ix of model.indexes) {
                if (ix.comment && ix.name) {
                    comment(`INDEX ${qualify(schema, ix.name)}`, ix.comment);
                }
            }
            return { statements, errors: [] };
        }

        const target = qualify(schema, orig.name);
        const origCols = new Map(orig.columns.map(c => [c.id, c]));
        const origIx = new Map(orig.indexes.map(i => [i.id, i]));
        const origFk = new Map(orig.foreignKeys.map(f => [f.id, f]));
        const keptIds = new Set([...model.columns, ...model.indexes, ...model.foreignKeys].map(x => x.id));

        // foreign keys go first (dropped) and last (added), so the columns and indexes between can change
        const dropFks = orig.foreignKeys.filter(f => !keptIds.has(f.id) ||
            !sameFk(f, model.foreignKeys.find(m => m.id === f.id)));
        if (dropFks.length) {
            add(`ALTER TABLE ${target}\n    ` +
                dropFks.map(f => `DROP CONSTRAINT ${quoteIdent(f.name)}`).join(',\n    '));
        }

        // indexes before columns: dropping a column drops its indexes, and a DROP INDEX after it would fail
        const dropIndexes = [];
        const drops = [];
        for (const ix of orig.indexes) {
            const now = model.indexes.find(m => m.id === ix.id);
            if (!now || (!sameIndex(ix, now) && !onlyRenamed(ix, now))) {
                if (ix.constraint) {
                    drops.push(`DROP CONSTRAINT ${quoteIdent(ix.name)}`);
                } else {
                    dropIndexes.push(qualify(schema, ix.name));
                }
            }
        }
        if (dropIndexes.length) {
            add('DROP INDEX ' + dropIndexes.join(', '));
        }
        for (const c of orig.columns) {
            if (!keptIds.has(c.id)) {
                drops.push(`DROP COLUMN ${quoteIdent(c.name)}`);
            }
        }
        if (drops.length) {
            add(`ALTER TABLE ${target}\n    ` + drops.join(',\n    '));
        }

        for (const c of model.columns) {
            const o = origCols.get(c.id);
            if (o && o.name !== c.name) {
                add(`ALTER TABLE ${target} RENAME COLUMN ${quoteIdent(o.name)} TO ${quoteIdent(c.name)}`);
            }
        }

        const clauses = [];
        const comments = [];
        for (const c of model.columns) {
            const o = origCols.get(c.id);
            const col = quoteIdent(c.name);
            const alter = text => clauses.push(`ALTER COLUMN ${col} ${text}`);
            if (!o) {
                if (c.generated) {
                    return { statements: [], errors: [`${c.name}: generated columns are made in a console.`] };
                }
                clauses.push(`ADD COLUMN ${columnDef(c)}`);
                if (c.comment) {
                    comments.push([`COLUMN ${target}.${col}`, c.comment]);
                }
                continue;
            }
            if (o.generated) {
                // COMMENT ON is a statement of its own, so a generated column's comment can change here
                if (!sameColumn(o, { ...c, comment: o.comment })) {
                    return { statements: [], errors: [`${o.name} is a generated column; change it in a console.`] };
                }
                if (norm(o.comment) !== norm(c.comment)) {
                    comments.push([`COLUMN ${target}.${col}`, c.comment]);
                }
                continue;
            }
            if (o.identity && !c.identity) {
                alter('DROP IDENTITY');
            }
            const typeChanged = norm(o.type) !== norm(c.type);
            if (typeChanged || norm(o.collation) !== norm(c.collation)) {
                const type = String(c.type).trim();
                alter(`TYPE ${type}${c.collation ? ' COLLATE ' + c.collation : ''}` +
                    (typeChanged ? ` USING ${col}::${type}` : ''));
            }
            if (norm(o.defaultSql) !== norm(c.defaultSql)) {
                alter(hasText(c.defaultSql) ? `SET DEFAULT ${String(c.defaultSql).trim()}` : 'DROP DEFAULT');
            }
            if (o.nullable !== c.nullable) {
                alter(c.nullable ? 'DROP NOT NULL' : 'SET NOT NULL');
            }
            if (c.identity && !o.identity) {
                alter(`ADD GENERATED ${c.identity} AS IDENTITY`);
            } else if (c.identity && o.identity !== c.identity) {
                alter(`SET GENERATED ${c.identity}`);
            }
            if (norm(o.comment) !== norm(c.comment)) {
                comments.push([`COLUMN ${target}.${col}`, c.comment]);
            }
        }

        const creates = [];
        const indexRenames = [];
        for (const ix of model.indexes) {
            const o = origIx.get(ix.id);
            let made = false;
            if (o && sameIndex(o, ix)) {
                // unchanged
            } else if (o && onlyRenamed(o, ix)) {
                indexRenames.push(o.constraint
                    ? `ALTER TABLE ${target} RENAME CONSTRAINT ${quoteIdent(o.name)} TO ${quoteIdent(ix.name)}`
                    : `ALTER INDEX ${qualify(schema, o.name)} RENAME TO ${quoteIdent(ix.name)}`);
            } else if (ix.editable === false) {
                return { statements: [], errors: [`Index ${ix.name} has an expression; change it in a console.`] };
            } else {
                made = true;
                const def = constraintDef(ix, o, parsed.get(ix.id));
                if (def) {
                    clauses.push('ADD ' + def);
                } else {
                    creates.push(createIndexSql(ix, schema, orig.name, parsed.get(ix.id)));
                }
            }
            // a dropped and added index has lost its comment
            const oComment = o && !made ? o.comment || '' : '';
            // a new primary key is named by the server, so its comment needs a reload first
            const named = ix.kind === 'primary' ? Boolean(o && o.kind === 'primary') : Boolean(ix.name);
            if ((ix.comment || '') !== oComment && named) {
                comments.push([`INDEX ${qualify(schema, ix.kind === 'primary' && o ? o.name : ix.name)}`,
                    ix.comment]);
            }
        }
        if (clauses.length) {
            add(`ALTER TABLE ${target}\n    ` + clauses.join(',\n    '));
        }
        creates.forEach(add);
        indexRenames.forEach(add);
        if ((model.comment || '') !== (orig.comment || '')) {
            comment(`TABLE ${target}`, model.comment);
        }
        for (const [what, text] of comments) {
            comment(what, text);
        }
        if (newName !== orig.name) {
            add(`ALTER TABLE ${target} RENAME TO ${quoteIdent(newName)}`);
        }

        const addFks = model.foreignKeys.filter(f => !origFk.has(f.id) || !sameFk(origFk.get(f.id), f));
        if (addFks.length) {
            add(`ALTER TABLE ${qualify(schema, newName)}\n    ` + addFks.map(f => {
                const p = parsed.get(f.id);
                return 'ADD ' + fkDef(f, p.cols, p.ref, p.refCols);
            }).join(',\n    '));
        }
        return { statements, errors: [] };
    }

    // ------------------------------------------------------------ explorer actions

    const DROP_KINDS = { table: 'TABLE', view: 'VIEW', sequence: 'SEQUENCE', function: 'FUNCTION',
        procedure: 'PROCEDURE', trigger: 'TRIGGER' };

    /**
     * @param {object} [extra]  from the explorer node: `materialized` of a view, `table` of a trigger
     */
    function dropStatement(kind, schema, name, extra = {}) {
        const what = DROP_KINDS[kind];
        if (kind === 'schema') {
            return `DROP SCHEMA ${quoteIdent(schema)} CASCADE`;
        }
        if (!what) {
            throw new Error(`Cannot drop a ${kind}.`);
        }
        if (kind === 'function' || kind === 'procedure') {
            return `DROP ${what} ${routineRef(schema, name)}`;
        }
        if (kind === 'trigger') {
            if (!extra || !extra.table) {
                throw new Error(`Trigger ${name}: its table is not known.`);
            }
            return `DROP TRIGGER ${quoteIdent(name)} ON ${qualify(schema, extra.table)}`;
        }
        if (kind === 'view' && extra && extra.materialized) {
            return `DROP MATERIALIZED VIEW ${qualify(schema, name)}`;
        }
        return `DROP ${what} ${qualify(schema, name)}`;
    }

    function truncateStatement(schema, table) {
        return `TRUNCATE TABLE ${qualify(schema, table)}`;
    }

    return {
        tableDdl, foreignKeysDdl, loadTableModel, newTableModel, designStatements, dropStatement, truncateStatement,
        columnDef, fkRules: FK_RULES, indexKinds: INDEX_KINDS, designerFeatures: DESIGNER_FEATURES,
        transactionalDdl: true,
    };
};
