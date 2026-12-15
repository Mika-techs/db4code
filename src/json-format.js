'use strict';
// Re-indents JSON text without parsing it into JavaScript values, so big integers and long decimals stay exactly as
// the server sent them. Input that is not well-formed JSON comes back unchanged.

/**
 * @param {string} text
 * @param {string} [indent]
 * @returns {string}
 */
function formatJson(text, indent = '  ') {
    const s = String(text);
    const out = [];
    const stack = []; // '{' or '['
    let i = 0;
    let level = 0;
    let expectValue = true; // false right after a value, until a ',' or ':' or closing bracket
    const newline = () => '\n' + indent.repeat(level);
    while (i < s.length) {
        const c = s[i];
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
            i++;
            continue;
        }
        if (c === '"') {
            let j = i + 1;
            while (j < s.length && s[j] !== '"') {
                j += s[j] === '\\' ? 2 : 1;
            }
            if (j >= s.length || !expectValue) {
                return s;
            }
            out.push(s.slice(i, j + 1));
            i = j + 1;
            expectValue = false;
            continue;
        }
        if (c === '{' || c === '[') {
            if (!expectValue) {
                return s;
            }
            const close = c === '{' ? '}' : ']';
            // keep empty containers on one line
            let j = i + 1;
            while (j < s.length && /\s/.test(s[j])) {
                j++;
            }
            if (s[j] === close) {
                out.push(c + close);
                i = j + 1;
                expectValue = false;
                continue;
            }
            stack.push(c);
            level++;
            out.push(c + newline());
            i++;
            continue;
        }
        if (c === '}' || c === ']') {
            const open = stack.pop();
            if (expectValue || open !== (c === '}' ? '{' : '[')) {
                return s;
            }
            level--;
            out.push(newline() + c);
            i++;
            expectValue = false;
            continue;
        }
        if (c === ',') {
            if (expectValue || !stack.length) {
                return s;
            }
            out.push(',' + newline());
            i++;
            expectValue = true;
            continue;
        }
        if (c === ':') {
            if (expectValue || stack[stack.length - 1] !== '{') {
                return s;
            }
            out.push(': ');
            i++;
            expectValue = true;
            continue;
        }
        // number, true, false, null: copied as written
        const m = /^(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(s.slice(i, i + 400));
        if (!m || !expectValue) {
            return s;
        }
        out.push(m[1]);
        i += m[1].length;
        expectValue = false;
    }
    return stack.length || expectValue ? s : out.join('');
}

/** True when the text looks like a JSON object or array (cheap check before formatting). */
function looksLikeJson(text) {
    const t = String(text).trim();
    return (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'));
}

module.exports = { formatJson, looksLikeJson };
