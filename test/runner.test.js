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

test('fetchPage appends the next page and reports whether more exist', async () => {
    const { fetchPage } = require('../src/runner');
    const s = fakeSession({}, async (sql, h) => {
        h.onColumns([{ name: 'a' }]);
        h.onRows([['3'], ['4'], ['5']]);
    });
    const events = [];
    const r = await fetchPage({ session: s, key: 'k', resultId: 'r1', sql: 'SELECT a FROM t;', offset: 2, settings,
        emit: e => events.push(e) });
    assert.deepStrictEqual(s.sent, ['SELECT a FROM t LIMIT 3 OFFSET 2']);
    assert.deepStrictEqual(events.map(e => e.type), ['rows', 'result-end']);
    assert.deepStrictEqual(events[0].rows, [['3'], ['4']]);
    assert.deepStrictEqual(r, { ok: true, rows: 4, truncated: true });
});

test('fetchPage with a sort replaces the result', async () => {
    const { fetchPage } = require('../src/runner');
    const s = fakeSession({}, async (sql, h) => {
        h.onColumns([{ name: 'a' }]);
        h.onRows([['9']]);
    });
    const events = [];
    const r = await fetchPage({ session: s, key: 'k', resultId: 'r1', sql: 'SELECT a FROM t', offset: 0, settings,
        orderBy: [{ index: 0, desc: true }], emit: e => events.push(e) });
    assert.strictEqual(s.sent[0], 'SELECT a FROM t\nORDER BY 1 DESC LIMIT 3');
    assert.deepStrictEqual(events.map(e => e.type), ['result-reset', 'rows', 'result-end']);
    assert.deepStrictEqual(r, { ok: true, rows: 1, truncated: false });
});

test('fetchPage refuses statements that are not a plain SELECT', async () => {
    const { fetchPage } = require('../src/runner');
    const s = fakeSession({}, async () => {});
    const events = [];
    const r = await fetchPage({ session: s, key: 'k', resultId: 'r1', sql: 'SHOW TABLES', offset: 0, settings,
        orderBy: [{ index: 0, desc: false }], emit: e => events.push(e) });
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(s.sent, []);
    assert.strictEqual(events[0].level, 'error');
});

test('Explain plan runs EXPLAIN FORMAT=JSON and emits the tree instead of a grid', async () => {
    const json = JSON.stringify({ query_block: { select_id: 1, table: { table_name: 't', access_type: 'ALL' } } });
    const s = fakeSession({}, async (sql, h) => {
        h.onColumns([{ name: 'EXPLAIN' }]);
        h.onRows([[json]]);
    });
    const { res, events } = await run(s, 'SELECT * FROM t', { explain: 'plan' });
    assert.strictEqual(res.failed, false);
    assert.deepStrictEqual(s.sent, ['EXPLAIN FORMAT=JSON SELECT * FROM t']);
    assert.ok(!events.some(e => e.type === 'result-start'));
    const plan = events.find(e => e.type === 'plan');
    assert.strictEqual(plan.raw, json);
    assert.strictEqual(plan.plan.root.children[0].label, 't (ALL)');
});

test('a plan that cannot be read is an error that points to the raw explain', async () => {
    const s = fakeSession({}, async (sql, h) => {
        h.onColumns([{ name: 'EXPLAIN' }]);
        h.onRows([['nonsense']]);
    });
    const { res, events } = await run(s, 'SELECT 1', { explain: 'plan' });
    assert.strictEqual(res.failed, true);
    assert.match(events.at(-1).text, /Explain Plan \(Raw\)/);
});
