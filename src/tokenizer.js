'use strict';
// Tolerant SQL tokenizer. Knows nothing about a particular database: quote characters and comment styles come from the
// dialect's `lex` options, so the same code serves MySQL now and PostgreSQL later. Never throws; unterminated strings
// and comments run to the end of the input.

/**
 * @typedef {object} LexOptions
 * @property {string[]} stringQuotes   characters that start a string literal
 * @property {string[]} identQuotes    characters that start a quoted identifier
 * @property {boolean} hashComments    `#` starts a line comment
 * @property {boolean} dashCommentNeedsSpace  `--` is a comment only when followed by whitespace (MySQL)
 * @property {boolean} backslashEscapes  backslash escapes the next character inside strings
 * @property {boolean} [dollarQuotes]  `$tag$ … $tag$` strings and `$1` placeholders (PostgreSQL)
 * @property {boolean} [escapeStrings]  `E'…'` strings, the only ones where backslash escapes (PostgreSQL)
 */

/**
 * @typedef {object} Token
 * @property {'ws'|'comment'|'string'|'ident'|'word'|'number'|'variable'|'param'|'op'|'punct'} type
 * @property {string} text
 * @property {number} start
 * @property {number} end
 * @property {string} [upper]  upper-cased text of a `word`
 */

const WORD_START = /[A-Za-z_\u0080-￿$]/;
const WORD_CHAR = /[A-Za-z0-9_\u0080-￿$]/;

function isLineCommentStart(text, i, lex) {
    const c = text[i];
    if (c === '#' && lex.hashComments) {
        return true;
    }
    if (c === '-' && text[i + 1] === '-') {
        if (!lex.dashCommentNeedsSpace) {
            return true;
        }
        const n = text[i + 2];
        return n === undefined || n === ' ' || n === '\t' || n === '\n' || n === '\r';
    }
    return false;
}

/** End index (exclusive) of a quoted section starting at `i`. Doubled quotes and (optionally) backslashes escape. */
function skipQuoted(text, i, quote, backslash) {
    let j = i + 1;
    while (j < text.length) {
        const c = text[j];
        if (backslash && c === '\\') {
            j += 2;
            continue;
        }
        if (c === quote) {
            if (text[j + 1] === quote) {
                j += 2;
                continue;
            }
            return j + 1;
        }
        j++;
    }
    return text.length;
}

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;

/**
 * End index (exclusive) of a string that needs more than a quote character: a dollar-quoted string or an `E'…'`
 * string. -1 when none starts at `i`. A `$` or `E` that continues a word does not start one.
 */
function skipSpecialString(text, i, lex) {
    const c = text[i];
    if ((c !== '$' && c !== 'E' && c !== 'e') || WORD_CHAR.test(text[i - 1] || '')) {
        return -1;
    }
    if (c === '$' && lex.dollarQuotes) {
        DOLLAR_TAG.lastIndex = i;
        const m = DOLLAR_TAG.exec(text);
        if (!m) {
            return -1;
        }
        const close = text.indexOf(m[0], i + m[0].length);
        return close < 0 ? text.length : close + m[0].length;
    }
    if (c !== '$' && lex.escapeStrings && text[i + 1] === "'") {
        return skipQuoted(text, i + 1, "'", true);
    }
    return -1;
}

function skipLine(text, i) {
    const nl = text.indexOf('\n', i);
    return nl < 0 ? text.length : nl;
}

function skipBlockComment(text, i) {
    const close = text.indexOf('*/', i + 2);
    return close < 0 ? text.length : close + 2;
}

/** @returns {Token[]} */
function tokenize(text, lex) {
    const out = [];
    let i = 0;
    const n = text.length;
    while (i < n) {
        const c = text[i];
        const start = i;
        const special = skipSpecialString(text, i, lex);
        let type;
        if (special >= 0) {
            i = special;
            type = 'string';
        } else if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') {
            while (i < n && /\s/.test(text[i])) {
                i++;
            }
            type = 'ws';
        } else if (isLineCommentStart(text, i, lex)) {
            i = skipLine(text, i);
            type = 'comment';
        } else if (c === '/' && text[i + 1] === '*') {
            i = skipBlockComment(text, i);
            type = 'comment';
        } else if (lex.stringQuotes.includes(c)) {
            i = skipQuoted(text, i, c, lex.backslashEscapes);
            type = 'string';
        } else if (lex.identQuotes.includes(c)) {
            i = skipQuoted(text, i, c, false);
            type = 'ident';
        } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] || ''))) {
            i++;
            while (i < n && /[0-9A-Za-z_.]/.test(text[i])) {
                // exponent sign: 1e-5
                if ((text[i] === 'e' || text[i] === 'E') && (text[i + 1] === '-' || text[i + 1] === '+')) {
                    i++;
                }
                i++;
            }
            type = 'number';
        } else if (c === '@') {
            i++;
            if (text[i] === '@') {
                i++;
            }
            while (i < n && (WORD_CHAR.test(text[i]) || text[i] === '.')) {
                i++;
            }
            type = 'variable';
        } else if (c === '$' && lex.dollarQuotes && /[0-9]/.test(text[i + 1] || '')) {
            i++;
            while (i < n && /[0-9]/.test(text[i])) {
                i++;
            }
            type = 'param';
        } else if (c === '?') {
            i++;
            type = 'param';
        } else if (c === ':' && WORD_START.test(text[i + 1] || '') && text[i - 1] !== ':') {
            i++;
            while (i < n && WORD_CHAR.test(text[i])) {
                i++;
            }
            type = 'param';
        } else if (WORD_START.test(c)) {
            while (i < n && WORD_CHAR.test(text[i])) {
                i++;
            }
            type = 'word';
        } else if ('(),;.'.includes(c)) {
            i++;
            type = 'punct';
        } else {
            i++;
            while (i < n && '<>=!|&+-*/%^~:'.includes(text[i]) && '<>=!|&:'.includes(c) &&
                !isLineCommentStart(text, i, lex) && !(text[i] === '/' && text[i + 1] === '*')) {
                i++;
            }
            type = 'op';
        }
        const tok = { type, text: text.slice(start, i), start, end: i };
        if (type === 'word') {
            tok.upper = tok.text.toUpperCase();
        }
        out.push(tok);
    }
    return out;
}

/** Tokens without whitespace and comments. */
function significant(tokens) {
    return tokens.filter(t => t.type !== 'ws' && t.type !== 'comment');
}

module.exports = {
    tokenize, significant, skipQuoted, skipSpecialString, skipLine, skipBlockComment, isLineCommentStart,
};
