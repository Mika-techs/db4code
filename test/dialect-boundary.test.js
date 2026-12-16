'use strict';
// Database specifics live only in src/dialect/ (docs/spec.md §4.3): MySQL and PostgreSQL behind one interface.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const B = '`';

function files(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
            return e.name === 'dialect' ? [] : files(p);
        }
        return e.name.endsWith('.js') ? [p] : [];
    });
}

for (const file of files(SRC)) {
    const rel = path.relative(SRC, file);
    test(`${rel} stays dialect-neutral`, () => {
        const text = fs.readFileSync(file, 'utf8');
        assert.doesNotMatch(text, /require\(['"](mysql2|pg|pg-cursor)['"]\)/, 'driver required outside src/dialect/');
        // a backtick-quoted identifier inside a string literal, or an escaped backtick in a template
        assert.doesNotMatch(text, new RegExp(`['"][^'"\\n]*${B}\\w+${B}[^'"\\n]*['"]`), 'backtick-quoted identifier');
        assert.doesNotMatch(text, new RegExp(`\\\\${B}`), 'escaped backtick');
        assert.doesNotMatch(text, /information_schema/i, 'information_schema outside the dialect');
        assert.doesNotMatch(text, /\bpg_(catalog|class|namespace|attribute|proc)\b/,
            'PostgreSQL catalog outside the dialect');
        const sql = /['"`]\s*(SELECT|SHOW|KILL|USE|SET|EXPLAIN|INSERT|UPDATE|DELETE|START|COMMIT|ROLLBACK)\s/;
        assert.doesNotMatch(text, sql, 'SQL text outside the dialect');
    });
}
