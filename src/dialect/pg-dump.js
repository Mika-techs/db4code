'use strict';
// PostgreSQL dump pieces: what the built-in dump writes around the DDL and data, the catalog lookups it needs
// (sequences and their values, identity and generated columns, view order, trigger functions), the schema-neutral
// rewrite of server DDL, and pg_dump's command line and environment.

const { tokenize, significant } = require('../tokenizer');

/**
 * @param {object} o
 * @param {(name: string) => string} o.quoteIdent
 * @param {(s: string) => string} o.quoteString
 * @param {(schema: string, name: string) => string} o.qualify
 * @param {object} o.lex  the dialect's lexer options
 */
module.exports = function dump({ quoteIdent, quoteString, qualify, lex }) {

    function dumpHeader(schema, version) {
        return [
            `-- DB4Code dump of schema ${schema}`,
            `-- Server ${version}, ${new Date().toISOString()}`,
            '',
            "SET client_encoding = 'UTF8';",
            'SET standard_conforming_strings = on;',
            // functions may refer to tables and functions created later in the file
            'SET check_function_bodies = false;',
            'SET client_min_messages = warning;',
            '',
        ].join('\n') + '\n';
    }

    function dumpFooter() {
        return '';
    }

    /** CASCADE: dependent views and foreign keys of other tables go too; the dump writes them again. */
    function dropTableIfExists(name, kind, materialized) {
        const what = kind === 'view' ? (materialized ? 'MATERIALIZED VIEW' : 'VIEW')
            : kind === 'sequence' ? 'SEQUENCE' : kind === 'type' ? 'TYPE' : 'TABLE';
        return `DROP ${what} IF EXISTS ${quoteIdent(name)} CASCADE;`;
    }

    /** Function bodies are dollar-quoted, so the splitter needs no DELIMITER; showCreate already ends in ';'. */
    function delimited(ddl) {
        return ddl;
    }

    /** True when `tok` names `schema`: quoted exactly, or unquoted (folded to lower case). */
    function namesSchema(tok, schema) {
        if (tok.type === 'ident') {
            return tok.text === quoteIdent(schema);
        }
        return tok.type === 'word' && tok.text.toLowerCase() === schema;
    }

    /**
     * Server DDL made schema-neutral, so the dump restores into whatever schema the file is run in: `schema.` is
     * taken off qualified names, and off `'schema.name'::regclass` literals (serial defaults). Dollar-quoted bodies
     * stay as written. A table alias that happens to equal the schema name would lose its prefix too; PostgreSQL
     * prints aliases only where they differ from table names, so that needs a table named like its schema.
     */
    function unqualifyDdl(ddl, schema) {
        const tokens = tokenize(ddl, lex);
        const sig = significant(tokens);
        const cuts = []; // [start, end, replacement]
        for (let i = 0; i < sig.length; i++) {
            const t = sig[i];
            const prev = sig[i - 1];
            const next = sig[i + 1];
            if (next && next.text === '.' && namesSchema(t, schema) && !(prev && prev.text === '.') &&
                sig[i + 2] && (sig[i + 2].type === 'word' || sig[i + 2].type === 'ident')) {
                cuts.push([t.start, next.end, '']);
                continue;
            }
            if (t.type === 'string' && t.text.startsWith("'") && next && next.text === '::' && sig[i + 2] &&
                /^regclass$/i.test(sig[i + 2].text)) {
                const inner = t.text.slice(1, -1).split("''").join("'");
                for (const head of [quoteIdent(schema) + '.', schema + '.']) {
                    if (inner.startsWith(head) && (head[0] === '"' || schema === schema.toLowerCase())) {
                        cuts.push([t.start, t.end, quoteString(inner.slice(head.length))]);
                        break;
                    }
                }
            }
        }
        let out = ddl;
        for (const [start, end, text] of cuts.reverse()) {
            out = out.slice(0, start) + text + out.slice(end);
        }
        return out;
    }

    /**
     * Sequences of a schema, or only those owned by `tables`: whether a table column owns them (serial) or they
     * belong to an identity column (created with the table), and the value to restore (null when never used).
     * @returns {Promise<{name: string, table: string|null, column: string|null, identity: boolean,
     *          value: string|null}[]>}
     */
    async function dumpSequences(db, schema, tables) {
        const r = await db.query(
            'SELECT c.relname AS name, t.relname AS "table", a.attname AS "column", d.deptype AS dep, ' +
            'ps.last_value::text AS value FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ' +
            "LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid " +
            "AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i') " +
            'LEFT JOIN pg_class t ON t.oid = d.refobjid ' +
            'LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid ' +
            'LEFT JOIN pg_sequences ps ON ps.schemaname = n.nspname AND ps.sequencename = c.relname ' +
            "WHERE n.nspname = $1 AND c.relkind = 'S' ORDER BY c.relname", [schema]);
        return r.rows
            .map(x => ({ name: String(x.name), table: x.table || null, column: x.column || null,
                identity: x.dep === 'i', value: x.value == null ? null : String(x.value) }))
            .filter(s => !tables || (s.table && tables.includes(s.table)));
    }

    /**
     * Enum and domain types of the schema (for a table selection: those its columns use), as CREATE statements in an
     * order that restores: enums first, then domains. Types that belong to an extension are left out.
     * @returns {Promise<{name: string, ddl: string}[]>}
     */
    async function dumpTypes(db, schema, tables) {
        const r = await db.query(
            'SELECT t.typname AS name, t.typtype AS kind, ' +
            '(SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)::text ' +
            'AS labels, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull AS "notNull", ' +
            't.typdefault AS def, (SELECT json_agg(json_build_array(c.conname, pg_get_constraintdef(c.oid)) ' +
            // contype c only: PostgreSQL 17 also lists the domain's NOT NULL here, which typnotnull covers
            "ORDER BY c.conname) FROM pg_constraint c WHERE c.contypid = t.oid AND c.contype = 'c')::text AS checks " +
            'FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace ' +
            "WHERE n.nspname = $1 AND t.typtype IN ('e', 'd') AND NOT EXISTS (SELECT 1 FROM pg_depend d " +
            "WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e') " +
            'AND ($2::text[] IS NULL OR EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid ' +
            'JOIN pg_type at ON at.oid = a.atttypid WHERE c.relnamespace = n.oid AND c.relname = ANY($2::text[]) ' +
            'AND NOT a.attisdropped AND (a.atttypid = t.oid OR at.typelem = t.oid))) ' +
            "ORDER BY t.typtype = 'd', t.typname",
        [schema, tables ? '{' + tables.map(x => '"' + x.replace(/["\\]/g, '\\$&') + '"').join(',') + '}' : null]);
        return r.rows.map(x => {
            const name = quoteIdent(x.name);
            if (x.kind === 'e') {
                const labels = JSON.parse(x.labels || '[]').map(quoteString).join(', ');
                return { name: x.name, ddl: `CREATE TYPE ${name} AS ENUM (${labels});` };
            }
            const parts = [`CREATE DOMAIN ${name} AS ${x.base}`];
            if (x.def != null) {
                parts.push(`DEFAULT ${x.def}`);
            }
            if (x.notNull === 'true') {
                parts.push('NOT NULL');
            }
            for (const [con, def] of JSON.parse(x.checks || '[]')) {
                parts.push(`CONSTRAINT ${quoteIdent(con)} ${def}`);
            }
            return { name: x.name, ddl: parts.join(' ') + ';' };
        });
    }

    /** Ties a serial sequence to its column again, so dropping the table drops the sequence. */
    function sequenceOwnedBy(seq) {
        return `ALTER SEQUENCE ${quoteIdent(seq.name)} OWNED BY ${quoteIdent(seq.table)}.${quoteIdent(seq.column)};`;
    }

    /**
     * Restores a sequence's value. Owned ones are found through their column, since an identity sequence gets its
     * name when the table is created.
     */
    function setSequenceValue(seq) {
        const target = seq.table
            ? `pg_get_serial_sequence(${quoteString(quoteIdent(seq.table))}, ${quoteString(seq.column)})`
            : quoteString(quoteIdent(seq.name));
        return `SELECT setval(${target}, ${seq.value}, true);`;
    }

    /**
     * How to dump one table's rows: generated columns are left out of the SELECT (the server computes them), and
     * GENERATED ALWAYS identity columns accept the dumped values only while switched to BY DEFAULT.
     * @returns {Promise<{columns: string[]|null, before: string, after: string}>}
     */
    async function dumpTablePlan(db, schema, table) {
        // to_jsonb: attgenerated does not exist before PostgreSQL 12
        const r = await db.query(
            "SELECT a.attname AS name, a.attidentity AS identity, to_jsonb(a) ->> 'attgenerated' AS generated " +
            'FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped ' +
            'ORDER BY a.attnum', [qualify(schema, table)]);
        const generated = r.rows.filter(x => x.generated && x.generated !== '');
        const always = r.rows.filter(x => x.identity === 'a').map(x => quoteIdent(x.name));
        const alter = mode => always.map(c => `ALTER TABLE ${quoteIdent(table)} ALTER COLUMN ${c} SET GENERATED ` +
            `${mode};\n`).join('');
        return {
            columns: generated.length ? r.rows.filter(x => !generated.includes(x)).map(x => String(x.name)) : null,
            before: alter('BY DEFAULT'),
            after: alter('ALWAYS'),
        };
    }

    /** Views ordered so that each comes after the views it reads from. */
    async function sortViews(db, schema, views) {
        const r = await db.query(
            'SELECT DISTINCT v.relname AS name, u.relname AS uses FROM pg_rewrite w ' +
            'JOIN pg_class v ON v.oid = w.ev_class JOIN pg_namespace n ON n.oid = v.relnamespace ' +
            "JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = w.oid " +
            "AND d.refclassid = 'pg_class'::regclass " +
            'JOIN pg_class u ON u.oid = d.refobjid AND u.oid <> v.oid ' +
            "WHERE n.nspname = $1 AND u.relnamespace = n.oid AND u.relkind IN ('v', 'm')", [schema]);
        const uses = new Map();
        for (const x of r.rows) {
            uses.set(x.name, [...(uses.get(x.name) || []), x.uses]);
        }
        const byName = new Map(views.map(v => [v.name, v]));
        const done = new Set();
        const out = [];
        const visit = (v, path) => {
            if (done.has(v.name) || path.has(v.name)) {
                return;
            }
            path.add(v.name);
            for (const u of uses.get(v.name) || []) {
                if (byName.has(u)) {
                    visit(byName.get(u), path);
                }
            }
            done.add(v.name);
            out.push(v);
        };
        for (const v of views) {
            visit(v, new Set());
        }
        return out;
    }

    /** Functions of this schema that the given triggers call, as `name(args)`, for a dump of some tables. */
    async function dumpTriggerRoutines(db, schema, triggers) {
        if (!triggers.length) {
            return [];
        }
        const r = await db.query(
            'SELECT DISTINCT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args ' +
            'FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace ' +
            'JOIN pg_proc p ON p.oid = tg.tgfoid ' +
            'WHERE n.nspname = $1 AND p.pronamespace = n.oid AND NOT tg.tgisinternal ' +
            'AND (c.relname, tg.tgname) IN (SELECT * FROM unnest($2::text[], $3::text[])) ORDER BY 1, 2',
        [schema, triggers.map(t => t.table), triggers.map(t => t.name)]);
        return r.rows.map(x => ({ name: String(x.name), kind: 'function', args: x.args || '' }));
    }

    // ------------------------------------------------------------ pg_dump

    const SSL_MODES = { disabled: 'disable', preferred: 'prefer', required: 'require', 'verify-ca': 'verify-ca',
        'verify-full': 'verify-full' };

    /** A ~/.pgpass line field: backslash and colon are escaped. */
    function passField(s) {
        return String(s).replace(/[\\:]/g, m => '\\' + m);
    }

    /** --dbname takes a connection string when the value has '='; a plain name otherwise. */
    function dbnameArg(name) {
        return name.includes('=') ? `dbname='${name.replace(/[\\']/g, m => '\\' + m)}'` : name;
    }

    /**
     * pg_dump's arguments, environment and password file. The password goes only into the private file named by
     * PGPASSFILE; PGPASSWORD and PGSERVICE from the editor's environment are cleared so they cannot win over it.
     * Data comes as INSERTs (COPY … FROM stdin cannot go through Run SQL File).
     * @param {object} c  host, port, user, database, schema, tables, ssl {mode, ca, cert, key}, toolVersion,
     *                    batchSize
     * @param {string} password
     * @param {string} secretFile  where the returned `secret` is written (mode 0600)
     * @returns {{args: string[], env: object, secret: string, dropLines: RegExp}}
     */
    function dumpToolSetup(c, password, secretFile) {
        const major = parseInt(String(c.toolVersion || ''), 10);
        const args = ['--host', c.host, '--port', String(c.port || 5432), '--username', c.user,
            '--dbname', dbnameArg(c.database || 'postgres'), '--no-password', '--no-owner', '--no-privileges',
            // column lists leave generated columns out, which a VALUES list cannot do on every server version
            '--no-tablespaces', '--encoding=UTF8', '--column-inserts',
            // several rows per INSERT from pg_dump 12 on
            ...(major >= 12 ? [`--rows-per-insert=${Math.max(1, c.batchSize || 100)}`] : [])];
        if (c.tables && c.tables.length) {
            // a quoted pattern matches exactly: no wildcards, case kept
            args.push(...c.tables.map(t => `--table=${qualify(c.schema, t)}`));
        } else {
            args.push(`--schema=${quoteIdent(c.schema)}`);
        }
        const ssl = c.ssl || {};
        const env = { PGPASSFILE: secretFile, PGPASSWORD: null, PGSERVICE: null,
            PGSSLMODE: SSL_MODES[ssl.mode || 'preferred'] || 'prefer',
            PGSSLROOTCERT: ssl.ca || null, PGSSLCERT: ssl.cert || null, PGSSLKEY: ssl.key || null };
        return {
            args,
            env,
            secret: `*:*:*:*:${passField(password || '')}\n`,
            // psql meta-commands of newer pg_dump versions, which only psql understands
            dropLines: /^\\(un)?restrict [A-Za-z0-9]+\r?$/,
        };
    }

    /**
     * Why the tool cannot dump this server, or null: pg_dump refuses servers of a newer major version.
     * @param {string} toolVersion  e.g. "16.4"
     * @param {string} serverVersion  e.g. "PostgreSQL 17.2"
     */
    function dumpToolProblem(toolVersion, serverVersion) {
        const tool = parseInt(String(toolVersion || ''), 10);
        const m = /(\d+)/.exec(String(serverVersion || ''));
        const server = m ? parseInt(m[1], 10) : NaN;
        if (tool && server && tool < server) {
            return `pg_dump ${toolVersion} cannot dump PostgreSQL ${server}. Install pg_dump ${server} or newer, ` +
                'or use Built-in.';
        }
        return null;
    }

    return {
        ddlTerminated: true,
        dumpDropsFirst: true,
        routinesBeforeViews: true,
        dumpToolCommands: ['pg_dump'],
        dumpHeader,
        dumpFooter,
        dropTableIfExists,
        delimited,
        unqualifyDdl,
        dumpSequences,
        dumpTypes,
        sequenceOwnedBy,
        setSequenceValue,
        dumpTablePlan,
        sortViews,
        dumpTriggerRoutines,
        dumpToolSetup,
        dumpToolProblem,
    };
};
