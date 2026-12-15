'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { runStatements } = require('../src/runner');
const { split } = require('../src/splitter');
const dialect = require('../src/dialect/mysql');

function fakeSession(def, behavior) {
    const sent = [];
    return {
        sent,
        dialect,
        def: { name: 'dev', readOnly: false, production: false, ...def },
        noted: null,
        noteSchema(key, s) { this.noted = s; },
        async run(key, sql, h) {
            sent.push(sql);
            await behavior(sql, h);
        },
    };
}

const settings = { resultLimit: 2, confirmDmlWithoutWhere: true };

async function run(session, sql, extra = {}) {
    const events = [];
    const history = [];
    const res = await runStatements({
        session, key: 'k', statements: split(sql, dialect.lex), settings,
        confirm: async () => false, emit: e => events.push(e), record: e => history.push(e), ...extra,
    });
    return { res, events, history };
}

test('auto-limit fetches one extra row to know whether more exist', async () => {
    const s = fakeSession({}, async (sql, h) => {
        h.onColumns([{ name: 'a' }]);
        h.onRows([['1'], ['2'], ['3']]);
    });
    const { events, history } = await run(s, 'SELECT a FROM t');
    assert.deepStrictEqual(s.sent, ['SELECT a FROM t LIMIT 3']);
    const rows = events.filter(e => e.type === 'rows').flatMap(e => e.rows);
    assert.deepStrictEqual(rows, [['1'], ['2']]);
    const end = events.find(e => e.type === 'result-end');
    assert.strictEqual(end.rowCount, 2);
    assert.strictEqual(end.truncated, true);
    assert.match(events.find(e => e.type === 'message').text, /2 rows retrieved .*limited to 2/);
    assert.strictEqual(history[0].rows, 2);
});

test('read-only connections refuse writes before sending', async () => {
    const s = fakeSession({ readOnly: true }, async () => {});
    const { res, events } = await run(s, 'SELECT 1; DELETE FROM t WHERE id = 1; SELECT 2');
    assert.strictEqual(res.failed, true);
    assert.deepStrictEqual(s.sent, ['SELECT 1 LIMIT 3']);
    assert.match(events.at(-1).text, /read-only/);
});

test('DML without WHERE asks first and stops when declined', async () => {
    const s = fakeSession({}, async () => {});
    const asked = [];
    const confirm = async m => { asked.push(m); return false; };
    const { res } = await run(s, 'UPDATE t SET a = 1; SELECT 1', { confirm });
    assert.strictEqual(res.failed, true);
    assert.strictEqual(s.sent.length, 0);
    assert.match(asked[0], /UPDATE without WHERE/);
});

test('errors map to the console line and stop the script', async () => {
    const s = fakeSession({}, async sql => {
        if (sql.startsWith('SELEC ')) {
            throw { sqlMessage: "syntax error near 'x' at line 2", sqlState: '42000', errno: 1064 };
        }
    });
    const { res, events, history } = await run(s, 'SELECT 1;\n\nSELEC x\nFROM y;\nSELECT 3');
    assert.strictEqual(res.failed, true);
    const err = events.find(e => e.level === 'error');
    assert.strictEqual(err.line, 3);
    assert.strictEqual(s.sent.length, 2);
    assert.strictEqual(history[1].ok, false);
});

test('USE updates the console schema; affected rows are reported', async () => {
    const s = fakeSession({}, async (sql, h) => {
        if (sql.startsWith('UPDATE')) {
            h.onOk({ affectedRows: 3 });
        }
    });
    let schema = null;
    const { events } = await run(s, 'USE other; UPDATE t SET a = 1 WHERE b', { onSchema: x => { schema = x; } });
    assert.strictEqual(schema, 'other');
    assert.strictEqual(s.noted, 'other');
    assert.match(events.at(-1).text, /^3 rows affected/);
});
