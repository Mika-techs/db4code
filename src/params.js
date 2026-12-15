'use strict';
// `:name` and `?` placeholders in console statements. The user types each value as SQL (42, 'text', NULL, NOW()),
// and it replaces the placeholder as it is, like IntelliJ's parameter dialog. Placeholders inside strings, quoted
// names and comments are not placeholders: the tokenizer already tells them apart.

const { tokenize, significant } = require('./tokenizer');

/**
 * @typedef {object} Param
 * @property {string} name   `:id`, or `?1`, `?2`, … by position for `?`
 * @property {number} start  offset in the statement text
 * @property {number} end
 */

/**
 * Placeholders of one statement. CREATE statements are skipped: procedure bodies use `label:` syntax that looks like
 * a parameter.
 * @returns {Param[]}
 */
function findParams(text, lex) {
    const tokens = tokenize(text, lex);
    const first = significant(tokens)[0];
    if (first && first.type === 'word' && first.upper === 'CREATE') {
        return [];
    }
    let n = 0;
    return tokens.filter(t => t.type === 'param').map(t => ({
        name: t.text === '?' ? '?' + ++n : t.text,
        start: t.start,
        end: t.end,
    }));
}

/** Distinct names in order of first use, over several statements. */
function paramNames(lists) {
    const seen = new Set();
    for (const list of lists) {
        for (const p of list) {
            seen.add(p.name);
        }
    }
    return [...seen];
}

/** Statement text with each placeholder replaced by its value. */
function substitute(text, params, values) {
    let out = text;
    for (const p of [...params].sort((a, b) => b.start - a.start)) {
        out = out.slice(0, p.start) + values[p.name] + out.slice(p.end);
    }
    return out;
}

module.exports = { findParams, paramNames, substitute };
