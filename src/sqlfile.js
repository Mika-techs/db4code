'use strict';
// Runs a .sql file of any size: reads it in chunks, splits what has arrived into statements, runs the complete ones
// and keeps the rest for the next chunk. A DELIMITER in effect at the cut is carried over.

const fs = require('fs');
const { StringDecoder } = require('string_decoder');
const { split } = require('./splitter');
const { tokenize } = require('./tokenizer');

const CHUNK = 1024 * 1024;

/**
 * Complete statements of `text` and where the unfinished rest starts. The last statement counts as complete only
 * when its delimiter follows (or at the end of the file).
 */
function completeStatements(text, lex, atEnd) {
    const all = split(text, lex);
    if (atEnd || !all.length) {
        return { statements: all, rest: atEnd ? text.length : 0, delimiter: all.length ? all[all.length - 1]
            .delimiter : ';' };
    }
    const last = all[all.length - 1];
    const after = text.slice(last.end);
    const lastDone = after.trimStart().startsWith(last.delimiter);
    const done = lastDone ? all : all.slice(0, -1);
    if (!done.length) {
        return { statements: [], rest: 0, delimiter: ';' };
    }
    const end = done[done.length - 1];
    const cut = end.end + text.slice(end.end).indexOf(end.delimiter) + end.delimiter.length;
    return { statements: done, rest: cut, delimiter: end.delimiter };
}

/**
 * @param {object} p
 * @param {import('./session').Session} p.session
 * @param {string} p.key
 * @param {string} [p.schema]
 * @param {string} p.file
 * @param {(e: {statement: object, line: number, message: string}) => Promise<'stop'|'continue'>} p.onError
 * @param {(done: {bytes: number, total: number, statements: number}) => void} [p.onProgress]
 * @param {() => boolean} [p.isCancelled]
 * @param {(sql: string, ms: number) => void} [p.logSql]
 * @param {number} [p.chunkSize]
 * @returns {Promise<{statements: number, failed: number, cancelled: boolean, stopped: boolean}>}
 */
async function runSqlFile(p) {
    const { session } = p;
    const d = session.dialect;
    const total = fs.statSync(p.file).size;
    const decoder = new StringDecoder('utf8');
    const readOnly = session.def.readOnly;
    let buffer = '';
    let prefixLines = 0; // lines of a carried-over DELIMITER line at the start of the buffer
    let baseLine = 0; // file line of the buffer's first character (after the prefix)
    let bytes = 0;
    let ran = 0;
    let failed = 0;
    const result = extra => ({ statements: ran, failed, cancelled: false, stopped: false, ...extra });

    const runAll = async statements => {
        for (const st of statements) {
            if (p.isCancelled && p.isCancelled()) {
                return 'cancelled';
            }
            const line = baseLine + st.line - prefixLines;
            const started = Date.now();
            try {
                if (readOnly && !d.isReadOnlyStatement(tokenize(st.text, d.lex))) {
                    throw new Error(`"${session.def.name}" is read-only and this statement can change data.`);
                }
                await session.run(p.key, st.text, { schema: p.schema, onColumns() {}, onRows() {}, onOk() {} });
                ran++;
                if (p.logSql) {
                    p.logSql(st.text, Date.now() - started);
                }
            } catch (err) {
                failed++;
                const message = err.sqlMessage ? d.describeError(err).message : String(err.message || err);
                if ((await p.onError({ statement: st, line, message })) === 'stop') {
                    return 'stopped';
                }
            }
        }
        return null;
    };

    const stream = fs.createReadStream(p.file, { highWaterMark: p.chunkSize || CHUNK });
    try {
        for await (const chunk of stream) {
            bytes += chunk.length;
            buffer += decoder.write(chunk);
            const { statements, rest, delimiter } = completeStatements(buffer, d.lex, false);
            const stop = await runAll(statements);
            if (stop) {
                return result({ [stop]: true });
            }
            if (rest > 0) {
                const consumed = buffer.slice(0, rest);
                baseLine += (consumed.match(/\n/g) || []).length - prefixLines;
                let next = buffer.slice(rest);
                prefixLines = 0;
                if (delimiter !== ';') {
                    next = `DELIMITER ${delimiter}\n` + next;
                    prefixLines = 1;
                }
                buffer = next;
            }
            if (p.onProgress) {
                p.onProgress({ bytes, total, statements: ran });
            }
        }
    } finally {
        stream.destroy();
    }
    buffer += decoder.end();
    const stop = await runAll(completeStatements(buffer, d.lex, true).statements);
    if (p.onProgress) {
        p.onProgress({ bytes: total, total, statements: ran });
    }
    return result(stop ? { [stop]: true } : {});
}

module.exports = { runSqlFile, completeStatements };
