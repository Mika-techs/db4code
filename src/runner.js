'use strict';
// Runs statements from a console: safety checks, auto-limit, execution, history and events for the results view.
// Plain Node; VS Code dialogs come in through `confirm`.

const { tokenize } = require('./tokenizer');
const { toRow } = require('./values');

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
 * @param {boolean} [p.explain]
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
        let sql = p.explain ? dialect.explain(stmt.text) : stmt.text;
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
                    finishCurrent();
                    current = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, rows: 0 };
                    p.emit({ type: 'result-start', resultId: current.id, sql: stmt.text, line: stmt.line, columns });
                },
                onRows: rows => {
                    let send = rows;
                    if (limited) {
                        const room = settings.resultLimit - current.rows;
                        send = room > 0 ? rows.slice(0, room) : [];
                    }
                    current.rows += rows.length;
                    rowCount += rows.length;
                    if (send.length) {
                        p.emit({ type: 'rows', resultId: current.id, rows: send.map(toRow) });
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

module.exports = { runStatements, firstLine };
