'use strict';
// Completion, hover and Go to Definition for SQL consoles. A tolerant look at one statement: which query scope the
// cursor is in, which tables (with aliases, CTEs and derived tables) that scope sees, and what kind of name fits at
// the cursor. No SQL parser; names, quoting and vocabulary come from the dialect, metadata from a catalog.

const { tokenize, significant } = require('./tokenizer');

// words after which a table name follows
const TABLE_START = new Set(['FROM', 'JOIN', 'STRAIGHT_JOIN', 'UPDATE', 'INTO', 'TABLE']);
// clause keywords and what they expect at the cursor
const CLAUSE = {
    SELECT: 'column', WHERE: 'column', ON: 'column', USING: 'column', SET: 'column', HAVING: 'column', BY: 'column',
    FROM: 'from', JOIN: 'from', STRAIGHT_JOIN: 'from', UPDATE: 'from', INTO: 'from', TABLE: 'from',
    LIMIT: 'other', VALUES: 'other', VALUE: 'other', UNION: 'other', INTERSECT: 'other', EXCEPT: 'other',
    WINDOW: 'other', INSERT: 'other', REPLACE: 'other', DELETE: 'other', WITH: 'other', CALL: 'other',
};
// words that end a table reference instead of being its alias
const NOT_ALIAS = new Set(['ON', 'USING', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'NATURAL',
    'STRAIGHT_JOIN', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'SET', 'VALUES', 'VALUE', 'UNION', 'WINDOW', 'FOR', 'LOCK',
    'PARTITION', 'USE', 'IGNORE', 'FORCE', 'SELECT', 'INTERSECT', 'EXCEPT', 'INTO', 'AS', 'WITH', 'FULL', 'LATERAL',
    'DEFAULT', 'RETURNING']);

/**
 * @typedef {object} TableRef
 * @property {string|null} schema
 * @property {string} name      table, CTE or (for a derived table) its alias
 * @property {string|null} alias
 * @property {string[]|null} columns  output columns of a CTE or derived table; null for a real table
 * @property {number} nameStart  offset of the name token in the statement (-1 for derived tables)
 */

function isName(t) {
    return t && (t.type === 'word' || t.type === 'ident');
}

function nameText(t, dialect) {
    return t.type === 'ident' ? dialect.unquoteIdent(t.text) : t.text;
}

/** Index of the matching close paren for each open paren in `sig` (or sig.length when unclosed). */
function matchParens(sig) {
    const match = new Map();
    const stack = [];
    sig.forEach((t, i) => {
        if (t.text === '(') {
            stack.push(i);
        } else if (t.text === ')' && stack.length) {
            match.set(stack.pop(), i);
        }
    });
    for (const i of stack) {
        match.set(i, sig.length);
    }
    return match;
}

function isQueryStart(t) {
    return t && t.type === 'word' && (t.upper === 'SELECT' || t.upper === 'WITH');
}

/** Output column names of a SELECT in sig[a, b): aliases, or the column of `x.col`, or a bare name. */
function selectListNames(sig, a, b, match, dialect) {
    let i = a;
    while (i < b && !(sig[i].type === 'word' && sig[i].upper === 'SELECT')) {
        i = sig[i].text === '(' ? match.get(i) + 1 : i + 1;
    }
    i++;
    const names = [];
    let item = [];
    const flush = () => {
        const last = item[item.length - 1];
        if (last && isName(last) && !(last.type === 'word' && /^(DISTINCT|ALL)$/.test(last.upper))) {
            names.push(nameText(last, dialect));
        }
        item = [];
    };
    for (; i < b; i++) {
        const t = sig[i];
        if (t.text === '(') {
            item.push(t);
            i = match.get(i);
            item.push({ type: 'punct', text: ')' });
            continue;
        }
        if (t.type === 'word' && (t.upper === 'FROM' || t.upper === 'INTO' || t.upper === 'UNION')) {
            break;
        }
        if (t.text === ',') {
            flush();
        } else {
            item.push(t);
        }
    }
    flush();
    return names;
}

/** CTEs of a `WITH` at sig[a]: name → output columns. */
function parseCtes(sig, a, b, match, dialect) {
    const ctes = new Map();
    let i = a + 1;
    if (sig[i] && sig[i].type === 'word' && sig[i].upper === 'RECURSIVE') {
        i++;
    }
    while (i < b && isName(sig[i])) {
        const name = nameText(sig[i], dialect);
        i++;
        let cols = null;
        if (sig[i] && sig[i].text === '(') {
            const end = match.get(i);
            cols = sig.slice(i + 1, end).filter(isName).map(t => nameText(t, dialect));
            i = end + 1;
        }
        if (sig[i] && sig[i].type === 'word' && sig[i].upper === 'AS') {
            i++;
        }
        if (!sig[i] || sig[i].text !== '(') {
            break;
        }
        const end = match.get(i);
        ctes.set(name, cols || selectListNames(sig, i + 1, end, match, dialect));
        i = end + 1;
        if (!sig[i] || sig[i].text !== ',') {
            break;
        }
        i++;
    }
    return ctes;
}

/** Table references at depth 0 of sig[a, b). */
function tableRefs(sig, a, b, match, dialect) {
    const refs = [];
    let clause = null;
    const alias = j => {
        let k = j;
        if (sig[k] && sig[k].type === 'word' && sig[k].upper === 'AS') {
            k++;
            return isName(sig[k]) ? { alias: nameText(sig[k], dialect), next: k + 1 } : { alias: null, next: k };
        }
        if (isName(sig[k]) && !(sig[k].type === 'word' && NOT_ALIAS.has(sig[k].upper))) {
            return { alias: nameText(sig[k], dialect), next: k + 1 };
        }
        return { alias: null, next: k };
    };
    const refAt = j => {
        const t = sig[j];
        if (!t || j >= b) {
            return;
        }
        if (t.text === '(') {
            const end = match.get(j);
            if (isQueryStart(sig[j + 1])) {
                const al = alias(end + 1);
                if (al.alias) {
                    refs.push({ schema: null, name: al.alias, alias: al.alias, nameStart: -1,
                        columns: selectListNames(sig, j + 1, end, match, dialect) });
                }
            }
            return;
        }
        if (!isName(t) || (t.type === 'word' && NOT_ALIAS.has(t.upper))) {
            return;
        }
        let schema = null;
        let nameTok = t;
        let k = j + 1;
        if (sig[k] && sig[k].text === '.' && isName(sig[k + 1])) {
            schema = nameText(t, dialect);
            nameTok = sig[k + 1];
            k += 2;
        }
        const al = alias(k);
        refs.push({ schema, name: nameText(nameTok, dialect), alias: al.alias, columns: null,
            nameStart: nameTok.start });
    };
    const first = sig[a];
    if (first && first.type === 'word' && (first.upper === 'DESCRIBE' || first.upper === 'DESC')) {
        refAt(a + 1);
    }
    for (let i = a; i < b; i++) {
        const t = sig[i];
        if (t.text === '(') {
            i = match.get(i);
            continue;
        }
        if (t.type === 'word' && CLAUSE[t.upper]) {
            clause = CLAUSE[t.upper];
        }
        if (t.type === 'word' && TABLE_START.has(t.upper)) {
            refAt(i + 1);
        } else if (t.text === ',' && clause === 'from') {
            refAt(i + 1);
        }
    }
    return refs;
}

/**
 * Looks at the statement around `offset`.
 * @param {string} text  one statement
 * @param {number} offset  cursor offset in `text`
 * @param {object} dialect
 * @returns {{
 *   mode: 'none'|'keyword'|'table'|'column'|'member',
 *   prefix: string, replaceStart: number, quoted: boolean,
 *   qualifier: string[], tableClause: boolean,
 *   refs: TableRef[], ctes: Map<string, string[]>
 * }}
 */
function analyze(text, offset, dialect) {
    const tokens = tokenize(text, dialect.lex);
    const at = tokens.find(t => t.start < offset && offset <= t.end) || null;
    const base = { prefix: '', replaceStart: offset, quoted: false, qualifier: [], tableClause: false, refs: [],
        ctes: new Map() };
    if (at && (at.type === 'string' || at.type === 'comment' || at.type === 'number' || at.type === 'variable') &&
        !(at.type === 'comment' && offset === at.end && at.text.startsWith('/*'))) {
        return { ...base, mode: 'none' };
    }
    let prefixTok = null;
    if (at && (at.type === 'word' || at.type === 'ident')) {
        prefixTok = at;
        base.replaceStart = at.start;
        base.quoted = at.type === 'ident';
        base.prefix = at.type === 'ident' ? at.text.slice(1, offset - at.start).replace(/`$/, '')
            : at.text.slice(0, offset - at.start);
    }
    const sig = significant(tokens);
    const match = matchParens(sig);
    // index of the first significant token at or after the cursor (the prefix itself counts as after)
    let cur = sig.findIndex(t => (prefixTok ? t === prefixTok : t.start >= offset));
    if (cur < 0) {
        cur = sig.length;
    }

    // qualifier: `name.name.` written right before the prefix (or the cursor), without spaces
    const qualifier = [];
    let q = cur - 1;
    let after = prefixTok ? prefixTok.start : offset;
    while (q >= 1 && qualifier.length < 2 && sig[q].text === '.' && sig[q].end === after && isName(sig[q - 1]) &&
        sig[q - 1].end === sig[q].start) {
        qualifier.unshift(nameText(sig[q - 1], dialect));
        after = sig[q - 1].start;
        q -= 2;
    }
    base.qualifier = qualifier;

    // query scopes around the cursor: innermost first, then the outer ones, then the whole statement
    const scopes = [];
    let inPlainParen = false;
    for (const [open, close] of [...match.entries()].sort((x, y) => y[0] - x[0])) {
        if (open < cur && close >= cur) {
            if (isQueryStart(sig[open + 1])) {
                scopes.push([open + 1, close]);
            } else if (!scopes.length) {
                inPlainParen = true;
            }
        }
    }
    scopes.push([0, sig.length]);

    const ctes = new Map();
    for (const [a, b] of [...scopes].reverse()) {
        if (sig[a] && sig[a].type === 'word' && sig[a].upper === 'WITH') {
            for (const [k, v] of parseCtes(sig, a, b, match, dialect)) {
                ctes.set(k, v);
            }
        }
    }
    const refs = [];
    for (const [a, b] of scopes) {
        refs.push(...tableRefs(sig, a, b, match, dialect));
    }
    for (const r of refs) {
        if (!r.schema && !r.columns && ctes.has(r.name)) {
            r.columns = ctes.get(r.name);
        }
    }
    base.refs = refs;
    base.ctes = ctes;

    // the clause the cursor is in, within the innermost scope
    const [sa] = scopes[0];
    let clause = null;
    for (let i = sa; i < q + 1 && i < sig.length; i++) {
        const t = sig[i];
        if (t.text === '(' && match.get(i) < cur) {
            i = match.get(i);
            continue;
        }
        if (t.text === '(') {
            continue;
        }
        if (t.type === 'word' && CLAUSE[t.upper]) {
            clause = CLAUSE[t.upper];
        }
    }
    const prev = sig[q];
    const prevWord = prev && prev.type === 'word' ? prev.upper : null;
    base.tableClause = Boolean(prevWord && TABLE_START.has(prevWord)) ||
        Boolean(prev && prev.text === ',' && clause === 'from' && !inPlainParen) ||
        ((prevWord === 'DESCRIBE' || prevWord === 'DESC') && q === 0);

    if (qualifier.length) {
        return { ...base, mode: 'member' };
    }
    if (base.tableClause) {
        return { ...base, mode: 'table' };
    }
    // after a table name in FROM / JOIN (clause 'from') comes an alias or a keyword
    if (inPlainParen || clause === 'column') {
        return { ...base, mode: 'column' };
    }
    return { ...base, mode: 'keyword' };
}

function sameName(a, b) {
    return a === b;
}

function sameNameCi(a, b) {
    return a.toLowerCase() === b.toLowerCase();
}

/** The table reference named or aliased `name` (exact match first, then ignoring case). */
function findRef(refs, name) {
    for (const eq of [sameName, sameNameCi]) {
        const byAlias = refs.find(r => r.alias && eq(r.alias, name));
        if (byAlias) {
            return byAlias;
        }
        const byName = refs.find(r => !r.alias && eq(r.name, name)) || refs.find(r => eq(r.name, name));
        if (byName) {
            return byName;
        }
    }
    return null;
}

/**
 * @typedef {object} Catalog  metadata, null for what is not loaded (yet)
 * @property {string} defaultSchema
 * @property {() => Promise<string[]|null>} schemas
 * @property {(schema: string) => Promise<object[]|null>} tables   [{name, kind, comment, engine, rowEstimate}]
 * @property {(schema: string, table: string) => Promise<object[]|null>} columns
 *   [{name, type, nullable, defaultValue, key, extra, comment}]
 */

/** Columns of a reference: from the CTE / derived table, else from the catalog. */
async function refColumns(ref, catalog) {
    if (ref.columns) {
        return ref.columns.map(name => ({ name }));
    }
    return catalog.columns(ref.schema || catalog.defaultSchema, ref.name);
}

async function findTable(catalog, schema, name) {
    const tables = await catalog.tables(schema);
    if (!tables) {
        return null;
    }
    return tables.find(t => sameName(t.name, name)) || tables.find(t => sameNameCi(t.name, name)) || null;
}

/**
 * Completion candidates.
 * @returns {Promise<{items: {label: string, kind: string, detail?: string, insertText: string,
 *   sortText: string}[], incomplete: boolean}>}
 */
async function complete(ctx, catalog, dialect, o = {}) {
    if (ctx.mode === 'none') {
        return { items: [], incomplete: false };
    }
    const items = [];
    let incomplete = false;
    const seen = new Set();
    const ident = name => (ctx.quoted ? dialect.quoteIdent(name) : dialect.writeIdent(name));
    const add = (label, kind, rank, detail, insertText) => {
        // the same column in two joined tables is two candidates
        const key = kind + '\0' + label + (kind === 'column' ? '\0' + detail : '');
        if (!seen.has(key)) {
            seen.add(key);
            items.push({ label, kind, detail, insertText: insertText || label, sortText: rank + label.toLowerCase() });
        }
    };
    const keywordCase = s => (o.keywordCase === 'lower' ? s.toLowerCase() : s);
    const addColumns = async (ref, rank) => {
        const cols = await refColumns(ref, catalog);
        if (!cols) {
            incomplete = true;
            return;
        }
        const from = ref.alias || ref.name;
        for (const c of cols) {
            add(c.name, 'column', rank, c.type ? `${c.type} · ${from}` : from, ident(c.name));
        }
    };
    const addTables = async (schema, rank) => {
        const tables = await catalog.tables(schema);
        if (!tables) {
            incomplete = true;
            return;
        }
        for (const t of tables) {
            add(t.name, t.kind === 'view' ? 'view' : 'table', rank, schema, ident(t.name));
        }
    };
    const addSchemas = async rank => {
        const schemas = await catalog.schemas();
        if (!schemas) {
            incomplete = true;
            return;
        }
        for (const s of schemas) {
            add(s, 'schema', rank, 'schema', ident(s));
        }
    };
    const addWords = (rank, withFunctions) => {
        if (ctx.quoted) {
            return;
        }
        for (const k of dialect.keywords) {
            add(keywordCase(k), 'keyword', rank, undefined);
        }
        if (withFunctions) {
            for (const f of dialect.functions) {
                add(keywordCase(f), 'function', rank, 'function', keywordCase(f) + '(');
            }
        }
    };

    if (ctx.mode === 'member') {
        const q = ctx.qualifier;
        if (q.length === 2) {
            const cols = await catalog.columns(q[0], q[1]);
            if (cols) {
                for (const c of cols) {
                    add(c.name, 'column', '0', c.type, ident(c.name));
                }
            } else {
                incomplete = true;
            }
        } else {
            const ref = ctx.tableClause ? null : findRef(ctx.refs, q[0]);
            if (ref) {
                await addColumns(ref, '0');
            } else {
                await addTables(q[0], '1');
            }
        }
    } else if (ctx.mode === 'table') {
        for (const name of ctx.ctes.keys()) {
            add(name, 'table', '0', 'common table expression', ident(name));
        }
        if (catalog.defaultSchema) {
            await addTables(catalog.defaultSchema, '1');
        }
        await addSchemas('2');
    } else if (ctx.mode === 'column') {
        for (const ref of ctx.refs) {
            await addColumns(ref, '0');
            add(ref.alias || ref.name, 'alias', '1', ref.alias ? `${ref.name}` : 'table', ident(ref.alias || ref.name));
        }
        addWords('3', true);
    } else {
        addWords('3', false);
    }
    return { items, incomplete };
}

/**
 * The name under the cursor and what it refers to: a table (or view) or a column. Null for anything else.
 * @returns {Promise<{kind: 'table', schema: string, name: string, info: object}
 *   | {kind: 'column', schema: string, table: string, info: object} | null>}
 */
async function resolveAt(text, offset, catalog, dialect) {
    const tokens = tokenize(text, dialect.lex);
    const tok = tokens.find(t => t.start <= offset && offset <= t.end && (t.type === 'word' || t.type === 'ident'));
    if (!tok) {
        return null;
    }
    const sig = significant(tokens);
    const i = sig.indexOf(tok);
    // the dotted chain the token is part of
    let first = i;
    while (first >= 2 && sig[first - 1].text === '.' && isName(sig[first - 2])) {
        first -= 2;
    }
    const parts = [];
    for (let k = first; k <= i; k += 2) {
        parts.push(nameText(sig[k], dialect));
    }
    const qualifies = sig[i + 1] && sig[i + 1].text === '.';
    const ctx = analyze(text, tok.end, dialect);
    const def = catalog.defaultSchema;
    const table = async (schema, name) => {
        const info = await findTable(catalog, schema, name);
        return info ? { kind: 'table', schema, name: info.name, info } : null;
    };
    const column = async (schema, tableName, name) => {
        const cols = await catalog.columns(schema, tableName);
        const info = cols && (cols.find(c => sameName(c.name, name)) || cols.find(c => sameNameCi(c.name, name)));
        return info ? { kind: 'column', schema, table: tableName, info } : null;
    };
    const name = parts[parts.length - 1];
    const isRefName = ctx.refs.some(r => r.nameStart === tok.start);
    if (parts.length === 3) {
        return column(parts[0], parts[1], name);
    }
    if (parts.length === 2) {
        if (isRefName || qualifies) {
            return table(parts[0], name);
        }
        const ref = findRef(ctx.refs, parts[0]);
        if (ref) {
            return ref.columns ? null : column(ref.schema || def, ref.name, name);
        }
        return table(parts[0], name);
    }
    if (isRefName) {
        const ref = ctx.refs.find(r => r.nameStart === tok.start);
        return ref.columns ? null : table(ref.schema || def, ref.name);
    }
    const ref = findRef(ctx.refs, name);
    if (ref && (qualifies || (ref.alias && sameNameCi(ref.alias, name)))) {
        return ref.columns ? null : table(ref.schema || def, ref.name);
    }
    for (const r of ctx.refs) {
        if (!r.columns) {
            const hit = await column(r.schema || def, r.name, name);
            if (hit) {
                return hit;
            }
        }
    }
    return def ? table(def, name) : null;
}

module.exports = { analyze, complete, resolveAt, findRef };
