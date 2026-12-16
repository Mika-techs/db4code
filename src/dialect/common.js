'use strict';
// Statement analysis both dialects share: what a statement is (plain SELECT, DML without WHERE), how to page, sort
// and filter a SELECT, and when a name needs quoting. Parameterized by the dialect's lexer options and quoting.

const { tokenize, significant } = require('../tokenizer');

/**
 * @param {object} o
 * @param {object} o.lex
 * @param {Set<string>} o.notPlain  top-level words that make a SELECT more than a plain read (INTO, FOR, …)
 * @param {Set<string>} [o.notPlainAnywhere]  words that do so at any depth (data-modifying CTEs)
 * @param {Set<string>} o.limitWords  top-level words that mean the query limits its rows itself
 */
function statements(o) {
    const anywhere = o.notPlainAnywhere || new Set();

    /**
     * Shape of a query: `null` unless it is a plain SELECT (or WITH … SELECT) that only reads; otherwise
     * `{ hasLimit, orderAt, body }`, where `body` is the text up to its last real token (no trailing `;` or comment)
     * and `orderAt` the offset of a top-level ORDER BY (or null).
     */
    function selectShape(sql) {
        const sig = significant(tokenize(sql, o.lex));
        let i = 0;
        while (sig[i] && sig[i].text === '(') {
            i++;
        }
        const first = sig[i];
        if (!first || first.type !== 'word' || (first.upper !== 'SELECT' && first.upper !== 'WITH')) {
            return null;
        }
        let depth = 0;
        let sawSelect = false;
        let hasLimit = false;
        let orderAt = null;
        for (let j = 0; j < sig.length; j++) {
            const t = sig[j];
            if (t.text === '(') {
                depth++;
            } else if (t.text === ')') {
                depth--;
            } else if (t.type === 'word' && anywhere.has(t.upper)) {
                return null;
            } else if (t.type === 'word' && depth === 0) {
                if (t.upper === 'SELECT') {
                    sawSelect = true;
                    orderAt = null; // ORDER BY of an earlier UNION part
                } else if (t.upper === 'ORDER' && sig[j + 1] && sig[j + 1].upper === 'BY') {
                    orderAt = t.start;
                } else if (o.limitWords.has(t.upper)) {
                    hasLimit = true;
                } else if (o.notPlain.has(t.upper)) {
                    return null;
                }
            }
        }
        if (!sawSelect) {
            return null;
        }
        let last = sig.length - 1;
        while (last >= 0 && sig[last].text === ';') {
            last--;
        }
        // cut after the last real token, so a trailing line comment cannot swallow what is appended
        return { hasLimit, orderAt, body: sql.slice(0, sig[last].end) };
    }

    /** True for a SELECT that only reads and returns one result set, so it can be wrapped, sorted and paged. */
    function isPlainSelect(sql) {
        return selectShape(sql) !== null;
    }

    function limitText(n, offset) {
        return ' LIMIT ' + Math.floor(Number(n)) + (offset > 0 ? ' OFFSET ' + Math.floor(Number(offset)) : '');
    }

    /**
     * `sql` with `LIMIT n [OFFSET k]` added when it is a plain SELECT without its own top-level limit; null when no
     * limit applies.
     */
    function limitClause(sql, n, offset = 0) {
        const shape = selectShape(sql);
        return shape && !shape.hasLimit ? shape.body + limitText(n, offset) : null;
    }

    /**
     * A page of a SELECT, sorted and filtered on the server, or null when `sql` is not a plain SELECT.
     * Sorting uses column positions, so duplicate or computed column names need no quoting. A sort replaces the
     * query's own top-level ORDER BY; only a filter, or a sort of a query with its own limit, wraps the query as a
     * derived table (which needs unique column names).
     * @param {string} sql
     * @param {{limit: number, offset?: number, where?: string, orderBy?: {index: number, desc: boolean}[]}} p
     */
    function pageQuery(sql, p) {
        const shape = selectShape(sql);
        if (!shape) {
            return null;
        }
        const where = (p.where || '').trim().replace(/;+\s*$/, '');
        const orderBy = p.orderBy || [];
        if (!where && !orderBy.length) {
            return shape.hasLimit ? (p.offset > 0 ? null : shape.body) : shape.body + limitText(p.limit, p.offset);
        }
        const order = orderBy.length
            ? '\nORDER BY ' + orderBy.map(s => (Math.floor(Number(s.index)) + 1) + (s.desc ? ' DESC' : '')).join(', ')
            : '';
        if (!where && !shape.hasLimit) {
            const base = shape.orderAt === null ? shape.body : sql.slice(0, shape.orderAt).trimEnd();
            return base + order + limitText(p.limit, p.offset);
        }
        let out = `SELECT * FROM (\n${shape.body}\n) AS q`;
        if (where) {
            out += `\nWHERE ${where}`;
        }
        // on its own line: the user's condition may end in a line comment
        return out + order + '\n' + limitText(p.limit, p.offset).trim();
    }

    /** Statement kind for the UI: the first keyword, lower case. */
    function statementKind(tokens) {
        const first = significant(tokens).find(t => t.type === 'word');
        return first ? first.upper.toLowerCase() : '';
    }

    /** UPDATE or DELETE without a top-level WHERE. */
    function isDmlWithoutWhere(tokens) {
        const sig = significant(tokens);
        const first = sig[0];
        if (!first || first.type !== 'word' || (first.upper !== 'UPDATE' && first.upper !== 'DELETE')) {
            return false;
        }
        let depth = 0;
        for (const t of sig) {
            if (t.text === '(') {
                depth++;
            } else if (t.text === ')') {
                depth--;
            } else if (depth === 0 && t.type === 'word' && t.upper === 'WHERE') {
                return false;
            }
        }
        return true;
    }

    return { selectShape, isPlainSelect, limitClause, pageQuery, statementKind, isDmlWithoutWhere };
}

/**
 * `identNeedsQuote` / `writeIdent` for a dialect.
 * @param {object} o
 * @param {(name: string) => string} o.quoteIdent
 * @param {() => string[]} o.keywords  reserved words (a function: the list is defined after the helpers)
 * @param {RegExp} o.plain  names that can stay unquoted (apart from keywords)
 */
function names(o) {
    let keywordSet = null;

    /** True when a name has to be quoted to be used as an identifier. */
    function identNeedsQuote(name) {
        if (!keywordSet) {
            keywordSet = new Set(o.keywords());
        }
        return !o.plain.test(name) || /^\d+$/.test(name) || keywordSet.has(name.toUpperCase());
    }

    /** Identifier as it is written into SQL: quoted only when needed. */
    function writeIdent(name) {
        return identNeedsQuote(name) ? o.quoteIdent(name) : name;
    }

    return { identNeedsQuote, writeIdent };
}

/**
 * Statement templates for the explorer's Generate actions and WHERE conditions for jumping between rows. Both
 * dialects write them the same way; quoting and literals come from the dialect.
 * @param {object} o
 * @param {(name: string) => string} o.quoteIdent
 * @param {(schema: string|null, name: string) => string} o.qualify
 * @param {(cell: any, numeric: boolean) => string} o.sqlLiteral
 */
function templates(o) {
    // `:name` asks for the value when the console runs it; names the tokenizer cannot read as one get `?`
    const param = name => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? ':' + name : '?');

    function insertTemplate(schema, table, columns) {
        return `INSERT INTO ${o.qualify(schema, table)} (${columns.map(o.quoteIdent).join(', ')})\n` +
            `VALUES (${columns.map(param).join(', ')})`;
    }

    function updateTemplate(schema, table, columns, keyColumns) {
        const set = columns.map(c => `${o.quoteIdent(c)} = ${param(c)}`).join(',\n    ');
        return `UPDATE ${o.qualify(schema, table)}\nSET ${set}\nWHERE ${keyMatch(keyColumns)}`;
    }

    function deleteTemplate(schema, table, keyColumns) {
        return `DELETE\nFROM ${o.qualify(schema, table)}\nWHERE ${keyMatch(keyColumns)}`;
    }

    function keyMatch(columns) {
        return columns.map(c => `${o.quoteIdent(c)} = ${param(c)}`).join('\n  AND ');
    }

    /**
     * Condition matching columns to values, for the WHERE field of a table editor.
     * @param {{column: string, value: any, numeric?: boolean}[]} pairs  value: a result cell (null: IS NULL)
     */
    function matchCondition(pairs) {
        return pairs.map(p => (p.value === null || p.value === undefined
            ? `${o.quoteIdent(p.column)} IS NULL`
            : `${o.quoteIdent(p.column)} = ${o.sqlLiteral(p.value, Boolean(p.numeric))}`)).join(' AND ');
    }

    return { insertTemplate, updateTemplate, deleteTemplate, matchCondition };
}

module.exports = { statements, names, templates };
