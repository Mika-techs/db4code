'use strict';
// Splits a script into statements. Handles strings, quoted identifiers, comments, `DELIMITER` lines (when the dialect
// allows them) and `BEGIN … END` bodies of stored programs written without a custom delimiter.

const { skipQuoted, skipSpecialString, skipLine, skipBlockComment, isLineCommentStart } = require('./tokenizer');

const DELIMITER_LINE = /^[ \t]*delimiter[ \t]+(\S+)[^\n]*/i;
const STORED_PROGRAM = new Set(['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT']);
// `END IF`, `END LOOP` … close constructs that never opened a level, so the END must not close one either.
const END_SUFFIX_NO_LEVEL = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);

/**
 * @typedef {object} Statement
 * @property {string} text   statement without delimiter and surrounding whitespace
 * @property {number} start  offset of `text` in the script
 * @property {number} end    offset just after `text`
 * @property {number} line   0-based line of `start`
 * @property {string} delimiter  delimiter in effect
 */

function lineAt(lineStarts, offset) {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= offset) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return lo;
}

function lineStartsOf(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') {
            starts.push(i + 1);
        }
    }
    return starts;
}

function readWord(text, i, delim) {
    let j = i;
    while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]) && !(j > i && text.startsWith(delim, j))) {
        j++;
    }
    return j;
}

function nextWord(text, i, delim) {
    let j = i;
    while (j < text.length && /\s/.test(text[j])) {
        j++;
    }
    const end = readWord(text, j, delim);
    return { word: text.slice(j, end).toUpperCase(), end };
}

/**
 * @param {string} text
 * @param {import('./tokenizer').LexOptions & {delimiterCommand?: boolean}} lex
 * @returns {Statement[]}
 */
function split(text, lex) {
    const lineStarts = lineStartsOf(text);
    const out = [];
    let delim = ';';
    let stmtStart = 0;
    let hasContent = false;
    let words = [];
    let compound = false;
    let depth = 0;
    let i = 0;

    const emit = endPos => {
        const raw = text.slice(stmtStart, endPos);
        const lead = raw.length - raw.trimStart().length;
        const body = raw.trim();
        if (body && hasContent) {
            const start = stmtStart + lead;
            out.push({
                text: body, start, end: start + body.length, line: lineAt(lineStarts, start), delimiter: delim,
            });
        }
        hasContent = false;
        words = [];
        compound = false;
        depth = 0;
    };

    while (i < text.length) {
        const atLineStart = i === 0 || text[i - 1] === '\n';
        if (atLineStart && lex.delimiterCommand && !hasContent) {
            const m = DELIMITER_LINE.exec(text.slice(i, skipLine(text, i)));
            if (m) {
                delim = m[1];
                i = skipLine(text, i);
                stmtStart = i;
                continue;
            }
        }
        const c = text[i];
        if (depth === 0 && text.startsWith(delim, i)) {
            emit(i);
            i += delim.length;
            stmtStart = i;
            continue;
        }
        const special = skipSpecialString(text, i, lex);
        if (special >= 0) {
            i = special;
            hasContent = true;
        } else if (isLineCommentStart(text, i, lex)) {
            i = skipLine(text, i);
        } else if (c === '/' && text[i + 1] === '*') {
            // MySQL runs /*! … */ and MariaDB /*M! … */ (mysqldump writes statements that way)
            if (lex.executableComments && (text[i + 2] === '!' || text.startsWith('M!', i + 2))) {
                hasContent = true;
            }
            i = skipBlockComment(text, i);
        } else if (lex.stringQuotes.includes(c)) {
            i = skipQuoted(text, i, c, lex.backslashEscapes);
            hasContent = true;
        } else if (lex.identQuotes.includes(c)) {
            i = skipQuoted(text, i, c, false);
            hasContent = true;
        } else if (/[A-Za-z_]/.test(c) && !/[A-Za-z0-9_$]/.test(text[i - 1] || '')) {
            const end = readWord(text, i, delim);
            const w = text.slice(i, end).toUpperCase();
            hasContent = true;
            i = end;
            if (words.length < 10) {
                words.push(w);
                if (!compound && delim === ';') {
                    if (words[0] === 'BEGIN' && words[1] === 'NOT') {
                        compound = true;
                        depth = 1; // the BEGIN was read before the block was recognized
                    } else {
                        compound = words[0] === 'CREATE' && STORED_PROGRAM.has(w);
                    }
                }
            }
            if (compound) {
                if (w === 'BEGIN' || w === 'CASE') {
                    depth++;
                } else if (w === 'END') {
                    const next = nextWord(text, i, delim);
                    if (END_SUFFIX_NO_LEVEL.has(next.word)) {
                        i = next.end;
                    } else {
                        if (next.word === 'CASE') {
                            i = next.end;
                        }
                        depth = Math.max(0, depth - 1);
                    }
                }
            }
        } else {
            if (!/\s/.test(c)) {
                hasContent = true;
            }
            i++;
        }
    }
    emit(text.length);
    return out;
}

/**
 * The statement the cursor belongs to: the one containing it, else the one ending on the cursor's line before it,
 * else the next one starting on the cursor's line.
 */
function statementAt(statements, offset, text) {
    const noNewline = (a, b) => !text.slice(Math.min(a, b), Math.max(a, b)).includes('\n');
    for (const s of statements) {
        if (offset >= s.start && offset <= s.end + s.delimiter.length) {
            return s;
        }
    }
    let prev = null;
    for (const s of statements) {
        if (s.end <= offset) {
            prev = s;
        }
    }
    if (prev && noNewline(prev.end, offset)) {
        return prev;
    }
    const next = statements.find(s => s.start >= offset);
    if (next && noNewline(offset, next.start)) {
        return next;
    }
    return null;
}

module.exports = { split, statementAt, lineStartsOf, lineAt };
