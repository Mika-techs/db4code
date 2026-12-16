'use strict';
// Runs statements from a console: safety checks, auto-limit, execution, history and events for the results view.
// Plain Node; VS Code dialogs come in through `confirm`.

const { tokenize } = require('./tokenizer');
const { toRow } = require('./values');

function newId() {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function firstLine(sql) {
    const line = sql.split('\n').find(l => l.trim()) || '';
    return line.length > 80 ? line.slice(0, 79) + '…' : line;
}

/**
 * @param {object} p
 * @param {import('./session').Session} p.session
 * @param {string} p.key  console identity
 * @param {string} [p.schema]  schema the console is bound to
 * @param {import('./splitter').Statement[]} p.statements
 * @param {{resultLimit: number, confirmDmlWithoutWhere: boolean}} p.settings
 * @param {(message: string, action: string) => Promise<boolean>} p.confirm  modal; true to go ahead
 * @param {(event: object) => void} p.emit  events for the results view
 * @param {(entry: object) => void} [p.record]  history
 * @param {(schema: string) => void} [p.onSchema]  called after a `USE`
 * @param {(sql: string, ms: number) => void} [p.logSql]
 * @param {() => boolean} [p.isCancelled]
 * @param {false|'plan'|'raw'} [p.explain]  'plan': EXPLAIN as JSON, shown as a tree; 'raw': EXPLAIN as a grid
 * @param {import('./values').BlobStore} [p.blobs]  keeps full byte values for opening and saving
 */
async function runStatements(p) {
    const { session, statements, settings } = p;
    const dialect = session.dialect;
    const def = session.def;
    let ok = 0;
    for (const stmt of statements) {
        if (p.isCancelled && p.isCancelled()) {
            break;
        }
        const planMode = p.explain === 'plan';
        let sql = planMode ? dialect.explainPlan(stmt.text) : p.explain ? dialect.explain(stmt.text) : stmt.text;
        const tokens = tokenize(sql, dialect.lex);
        const readOnly = dialect.isReadOnlyStatement(tokens);
        if (def.readOnly && !readOnly) {
            p.emit({ type: 'message', level: 'error', line: stmt.line, sql: stmt.text,
                text: `Not run: "${def.name}" is read-only and this statement can change data.` });
            return { ok, failed: true };
        }
        if (!readOnly && settings.confirmDmlWithoutWhere && dialect.isDmlWithoutWhere(tokens)) {
            const kind = dialect.statementKind(tokens).toUpperCase();
            const go = await p.confirm(`${kind} without WHERE affects every row:\n\n${firstLine(stmt.text)}`,
                `Run ${kind}`);
            if (!go) {
                p.emit({ type: 'message', level: 'info', line: stmt.line, sql: stmt.text, text: 'Skipped.' });
                return { ok, failed: true };
            }
        } else if (!readOnly && def.production) {
            const go = await p.confirm(
                `"${def.name}" is a production connection. Run this statement?\n\n${firstLine(stmt.text)}`, 'Run');
            if (!go) {
                p.emit({ type: 'message', level: 'info', line: stmt.line, sql: stmt.text, text: 'Skipped.' });
                return { ok, failed: true };
            }
        }
        // only a statement with one result set can be sorted, filtered or paged again
        const sortable = !p.explain && dialect.isPlainSelect(stmt.text);
        let limited = false;
        if (!p.explain && settings.resultLimit > 0) {
            const withLimit = dialect.limitClause(sql, settings.resultLimit + 1);
            if (withLimit) {
                sql = withLimit;
                limited = true;
            }
        }

        const started = Date.now();
        let current = null;
        let rowCount = 0;
        let affected = null;
        const planRows = [];
        const finishCurrent = () => {
            if (current) {
                const truncated = limited && current.rows > settings.resultLimit;
                p.emit({ type: 'result-end', resultId: current.id, rowCount: Math.min(current.rows,
                    limited ? settings.resultLimit : Infinity), truncated, ms: Date.now() - started });
                current = null;
            }
        };
        try {
            await session.run(p.key, sql, {
                schema: p.schema,
                onColumns: columns => {
                    if (planMode) {
                        return;
                    }
                    finishCurrent();
                    current = { id: newId(), rows: 0 };
                    p.emit({ type: 'result-start', resultId: current.id, sql: stmt.text, line: stmt.line, columns,
                        sortable });
                },
                onRows: rows => {
                    if (planMode) {
                        planRows.push(...rows);
                        return;
                    }
                    let send = rows;
                    if (limited) {
                        const room = settings.resultLimit - current.rows;
                        send = room > 0 ? rows.slice(0, room) : [];
                    }
                    current.rows += rows.length;
                    rowCount += rows.length;
                    if (send.length) {
                        p.emit({ type: 'rows', resultId: current.id, rows: send.map(r => toRow(r, p.blobs)) });
                    }
                },
                onOk: res => {
                    affected = (affected || 0) + (res.affectedRows || 0);
                },
            });
            finishCurrent();
            const ms = Date.now() - started;
            if (p.logSql) {
                p.logSql(stmt.text, ms);
            }
            if (planMode) {
                const raw = planRows.map(r => r[0]).filter(v => v !== null && v !== undefined).map(String).join('\n');
                let plan;
                try {
                    plan = dialect.parsePlan(raw);
                } catch (err) {
                    p.emit({ type: 'message', level: 'error', line: stmt.line, sql: stmt.text,
                        text: `The plan could not be read (${err.message}). Use Explain Plan (Raw) instead.` });
                    return { ok, failed: true };
                }
                p.emit({ type: 'plan', resultId: newId(), sql: stmt.text, line: stmt.line, plan, raw, ms });
                p.emit({ type: 'message', level: 'info', line: stmt.line, sql: stmt.text,
                    text: `Plan in ${ms} ms` });
                ok++;
                continue;
            }
            if (session.noteStatement) {
                session.noteStatement(p.key, dialect.transactionEffect(tokens), readOnly);
            }
            const schema = dialect.parseUse(tokens);
            if (schema) {
                session.noteSchema(p.key, schema);
                if (p.onSchema) {
                    p.onSchema(schema);
                }
            }
            const shown = limited ? Math.min(rowCount, settings.resultLimit) : rowCount;
            const text = affected !== null && rowCount === 0
                ? `${affected} row${affected === 1 ? '' : 's'} affected in ${ms} ms`
                : `${shown} row${shown === 1 ? '' : 's'} retrieved in ${ms} ms` +
                  (limited && rowCount > settings.resultLimit ? ` (limited to ${settings.resultLimit})` : '');
            p.emit({ type: 'message', level: 'info', line: stmt.line, sql: stmt.text, text });
            if (p.record) {
                const rows = affected !== null && rowCount === 0 ? affected : shown;
                p.record({ sql: stmt.text, ms, rows, ok: true });
            }
            ok++;
        } catch (err) {
            finishCurrent();
            const ms = Date.now() - started;
            const d = dialect.describeError(err);
            const line = d.line ? stmt.line + d.line - 1 : stmt.line;
            p.emit({ type: 'message', level: d.cancelled ? 'info' : 'error', line, sql: stmt.text,
                text: d.cancelled ? 'Cancelled.' : d.message });
            if (p.record) {
                p.record({ sql: stmt.text, ms, rows: null, ok: false, error: d.message });
            }
            return { ok, failed: true, cancelled: d.cancelled };
        }
    }
    return { ok, failed: false };
}

/**
 * Loads one page of an earlier result again, sorted and filtered as asked, on the console's connection. With
 * `offset` 0 the result is replaced (`result-reset`), otherwise the rows are appended.
 * @param {object} p
 * @param {import('./session').Session} p.session
 * @param {string} p.key
 * @param {string} [p.schema]
 * @param {string} p.resultId
 * @param {string} p.sql  the statement as the user wrote it
 * @param {number} p.offset
 * @param {string} [p.where]
 * @param {{index: number, desc: boolean}[]} [p.orderBy]
 * @param {{resultLimit: number}} p.settings
 * @param {(event: object) => void} p.emit
 * @param {(sql: string, ms: number) => void} [p.logSql]
 * @param {import('./values').BlobStore} [p.blobs]
 * @returns {Promise<{ok: boolean, rows: number, truncated: boolean}>}
 */
async function fetchPage(p) {
    const { session, settings } = p;
    const dialect = session.dialect;
    const limit = settings.resultLimit > 0 ? settings.resultLimit : 0;
    const sql = dialect.pageQuery(p.sql, {
        limit: limit ? limit + 1 : Number.MAX_SAFE_INTEGER, offset: p.offset, where: p.where, orderBy: p.orderBy,
    });
    if (!sql) {
        p.emit({ type: 'message', level: 'error', sql: p.sql,
            text: 'Only a plain SELECT can be paged, sorted or filtered.' });
        return { ok: false, rows: 0, truncated: false };
    }
    const started = Date.now();
    let got = 0;
    let sets = 0;
    try {
        await session.run(p.key, sql, {
            schema: p.schema,
            onColumns: columns => {
                sets++;
                if (p.offset === 0 && sets === 1) {
                    p.emit({ type: 'result-reset', resultId: p.resultId, columns, sql: p.sql,
                        orderBy: p.orderBy || [], where: p.where || '' });
                }
            },
            onRows: rows => {
                if (sets !== 1) {
                    return;
                }
                const room = limit ? limit - got : rows.length;
                const send = rows.slice(0, Math.max(0, room));
                got += rows.length;
                if (send.length) {
                    p.emit({ type: 'rows', resultId: p.resultId, rows: send.map(r => toRow(r, p.blobs)) });
                }
            },
            onOk: () => {},
        });
    } catch (err) {
        const d = dialect.describeError(err);
        const hint = d.duplicateColumn
            ? '\nThe filter runs on the query as a subquery, which needs unique column names. Add aliases.'
            : '';
        p.emit({ type: 'message', level: d.cancelled ? 'info' : 'error', sql,
            text: d.cancelled ? 'Cancelled.' : d.message + hint });
        p.emit({ type: 'result-end', resultId: p.resultId, rowCount: null, truncated: false,
            ms: Date.now() - started });
        return { ok: false, rows: 0, truncated: false };
    }
    const ms = Date.now() - started;
    if (p.logSql) {
        p.logSql(sql, ms);
    }
    const truncated = limit > 0 && got > limit;
    const rows = p.offset + Math.min(got, limit || got);
    p.emit({ type: 'result-end', resultId: p.resultId, rowCount: rows, truncated, ms });
    return { ok: true, rows, truncated };
}

module.exports = { runStatements, fetchPage, firstLine };
