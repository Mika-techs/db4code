'use strict';
// Formats a script statement by statement. Everything between statements (delimiters, DELIMITER lines, blank lines)
// stays as it is; a statement the formatter cannot parse, and stored program bodies, stay unchanged too.

const { split } = require('./splitter');

/**
 * @param {string} text
 * @param {object} dialect  needs `lex`, `formatStatement(sql, opts)` and `keepFormatting(sql)`
 * @param {object} [opts]  passed to formatStatement (keywordCase, tabWidth, useTabs, flavor)
 * @returns {{text: string, failed: number}} formatted text and the number of statements left unformatted
 */
function formatScript(text, dialect, opts) {
    let out = '';
    let pos = 0;
    let failed = 0;
    for (const s of split(text, dialect.lex)) {
        out += text.slice(pos, s.start);
        let formatted = s.text;
        if (!dialect.keepFormatting(s.text)) {
            try {
                formatted = dialect.formatStatement(s.text, opts).trim();
            } catch {
                failed++;
            }
        }
        out += formatted;
        pos = s.end;
    }
    return { text: out + text.slice(pos), failed };
}

module.exports = { formatScript };
