'use strict';
// Dumps a schema (or some tables) into a .sql file: DDL, data as INSERT batches, then views and stored programs.
// Either built in, streaming every table through its own SELECT, or with the dialect's dump tool (mysqldump,
// mariadb-dump, pg_dump) when it is installed. What differs between databases comes from the dialect: statement
// pieces, catalog lookups and a few flags (see dumpSchema).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { spawn, spawnSync } = require('child_process');
const { createWriter } = require('./writers');

function checkCancelled(p) {
    if (p.isCancelled && p.isCancelled()) {
        throw Object.assign(new Error('Cancelled.'), { userCancelled: true });
    }
}

/**
 * Built-in dump. Optional dialect parts, used when present:
 * - `ddlTerminated`: showCreate / tableDdl text already ends in ';'
 * - `dumpDropsFirst`: DROP … IF EXISTS for everything goes before the first CREATE (drops cascade), not per table
 * - `foreignKeysDdl` (with `tableDdl(…, {foreignKeys: false})`): foreign keys are added after all data
 * - `dumpSequences`, `sequenceOwnedBy`, `setSequenceValue`: sequences before the tables, their values after the data
 * - `dumpTypes`: types the tables use (enums, domains), before the sequences
 * - `dumpTablePlan`: columns to select and statements around a table's data
 * - `sortViews`: views in dependency order; `routinesBeforeViews`: routines come before views, not after
 * - `dumpTriggerRoutines`: functions the triggers of a table selection call
 * @param {object} p
 * @param {import('../session').Session} p.session
 * @param {string} p.key  connection for reading data
 * @param {string} p.schema
 * @param {string[]|null} p.tables  null for the whole schema
 * @param {{data: boolean, drop: boolean, programs: boolean, batchSize: number}} p.options
 * @param {import('./output').Output} p.out
 * @param {(what: string) => void} [p.onProgress]
 * @param {() => boolean} [p.isCancelled]
 */
async function dumpSchema(p) {
    const { session, schema, out } = p;
    const d = session.dialect;
    const db = await session.metaDb();
    const all = await d.listTables(db, schema);
    const chosen = p.tables ? all.filter(t => p.tables.includes(t.name)) : all;
    const tables = chosen.filter(t => t.kind === 'table');
    let views = chosen.filter(t => t.kind === 'view');
    if (d.sortViews) {
        views = await d.sortViews(db, schema, views);
    }
    const o = p.options;
    const end = text => (d.ddlTerminated ? text : text + ';');
    const neutral = text => d.unqualifyDdl(text, schema);
    const ddl = async (kind, name, extra) => neutral(await d.showCreate(db, kind, schema, name, extra));
    const tableDdl = async name => (d.foreignKeysDdl
        ? neutral(await d.tableDdl(db, schema, name, { foreignKeys: false })) : ddl('table', name));
    const sequences = d.dumpSequences ? await d.dumpSequences(db, schema, p.tables ? tables.map(t => t.name) : null)
        : [];
    // identity sequences come with their table
    const ownSequences = sequences.filter(s => !s.identity);
    // types the tables need (PostgreSQL enums and domains)
    const types = d.dumpTypes ? await d.dumpTypes(db, schema, p.tables ? tables.map(t => t.name) : null) : [];

    await out.write(d.dumpHeader(schema, session.serverVersion));
    if (o.drop && d.dumpDropsFirst) {
        const drops = [
            ...[...views].reverse().map(v => d.dropTableIfExists(v.name, 'view', v.materialized)),
            ...tables.map(t => d.dropTableIfExists(t.name, 'table')),
            ...ownSequences.map(s => d.dropTableIfExists(s.name, 'sequence')),
            ...[...types].reverse().map(x => d.dropTableIfExists(x.name, 'type')),
        ];
        await out.write('\n-- Drop\n\n' + drops.join('\n') + '\n');
    }
    for (const x of types) {
        await out.write(`\n-- Type ${x.name}\n\n${neutral(x.ddl)}\n`);
    }
    for (const s of ownSequences) {
        await out.write(`\n-- Sequence ${s.name}\n\n` + end(await ddl('sequence', s.name)) + '\n');
    }
    let rows = 0;
    for (const t of tables) {
        checkCancelled(p);
        if (p.onProgress) {
            p.onProgress(t.name);
        }
        await out.write(`\n-- Table ${t.name}\n\n` +
            (o.drop && !d.dumpDropsFirst ? d.dropTableIfExists(t.name, 'table') + '\n' : '') +
            end(await tableDdl(t.name)) + '\n');
        if (o.data) {
            rows += await dumpData(p, d, t.name);
        }
    }
    const values = sequences.filter(s => s.value !== null && s.value !== undefined);
    const tail = [
        ...ownSequences.filter(s => s.table && s.column).map(s => d.sequenceOwnedBy(s)),
        ...(o.data ? values.map(s => d.setSequenceValue(s)) : []),
    ];
    if (tail.length) {
        await out.write('\n-- Sequence values\n\n' + tail.join('\n') + '\n');
    }
    if (d.foreignKeysDdl) {
        for (const t of tables) {
            const fks = neutral(await d.foreignKeysDdl(db, schema, t.name)).trim();
            if (fks) {
                await out.write(`\n-- Foreign keys of ${t.name}\n\n${fks}\n`);
            }
        }
    }

    const writeProgram = async (kind, name, extra) => {
        await out.write(`\n-- ${kind[0].toUpperCase() + kind.slice(1)} ${name}\n\n` +
            d.delimited(await ddl(kind, name, extra)) + '\n');
    };
    // a PostgreSQL routine is known by its argument types; MySQL routines have no `args`
    const routineName = r => (r.args === undefined ? r.name : `${r.name}(${r.args})`);
    const writeRoutines = async () => {
        if (!o.programs) {
            return;
        }
        const routines = p.tables
            ? (d.dumpTriggerRoutines ? await d.dumpTriggerRoutines(db, schema, await chosenTriggers()) : [])
            : await d.listRoutines(db, schema);
        for (const r of routines) {
            await writeProgram(r.kind, routineName(r));
        }
    };
    const chosenTriggers = async () => (await d.listTriggers(db, schema))
        .filter(x => !p.tables || p.tables.includes(x.table));

    if (d.routinesBeforeViews) {
        await writeRoutines();
    }
    for (const v of views) {
        await out.write(`\n-- View ${v.name}\n\n` +
            (o.drop && !d.dumpDropsFirst ? d.dropTableIfExists(v.name, 'view', v.materialized) + '\n' : '') +
            end(await ddl('view', v.name)) + '\n');
    }
    if (!d.routinesBeforeViews) {
        await writeRoutines();
    }
    if (o.programs) {
        for (const tr of await chosenTriggers()) {
            await writeProgram('trigger', tr.name, { table: tr.table });
        }
        if (!p.tables) {
            for (const ev of await d.listEvents(db, schema)) {
                await writeProgram('event', ev.name);
            }
        }
    }
    await out.write(d.dumpFooter());
    return { tables: tables.length, views: views.length, rows };
}

/** Streams one table's rows as INSERT batches; returns how many rows were written. */
async function dumpData(p, d, table) {
    const { session, schema, out } = p;
    const plan = d.dumpTablePlan ? await d.dumpTablePlan(await session.metaDb(), schema, table)
        : { columns: null, before: '', after: '' };
    let rows = 0;
    let writer = null;
    await out.write(plan.before);
    await session.run(p.key, d.selectFrom(schema, table, plan.columns), {
        onColumns: columns => {
            writer = createWriter('sql', columns, { target: d.quoteIdent(table), batchSize: p.options.batchSize }, d);
        },
        onRows: async batch => {
            rows += batch.length;
            await out.write(writer.rows(batch));
        },
        onOk: () => {},
    });
    if (writer) {
        const rest = writer.end();
        await out.write(rest ? '\n' + rest : '');
    }
    await out.write(plan.after);
    return rows;
}

/**
 * The dialect's dump tool on the PATH (`dialect.dumpToolCommands`, else mysqldump / mariadb-dump): its command,
 * whether it is MariaDB's, and its version (e.g. "17.2"); null when there is none.
 * @param {object} [dialect]
 */
function findDumpTool(dialect) {
    const commands = (dialect && dialect.dumpToolCommands) || ['mysqldump', 'mariadb-dump'];
    for (const cmd of commands) {
        const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
        if (r.status === 0) {
            const m = /(\d+)\.(\d+)(\.\d+)?/.exec(r.stdout || '');
            return { command: cmd, mariadb: /mariadb/i.test(r.stdout), version: m ? m[0] : '' };
        }
    }
    return null;
}

/**
 * Command line, environment and secret file of a dump tool run. The dialect gives them through
 * `dumpToolSetup(conn, password, secretFile)`; MySQL's older pair dumpToolArgs / dumpToolDefaults also works.
 */
function toolSetup(p, secretFile) {
    const d = p.dialect;
    const conn = { ...p.conn, mariadbClient: p.tool.mariadb, toolVersion: p.tool.version };
    if (d.dumpToolSetup) {
        return d.dumpToolSetup(conn, p.password || '', secretFile);
    }
    return { args: d.dumpToolArgs(conn, secretFile), env: {}, secret: d.dumpToolDefaults(p.password || '') };
}

/** Child environment: ours with the tool's settings; null removes a variable. */
function childEnv(extra) {
    const env = { ...process.env };
    for (const [k, v] of Object.entries(extra || {})) {
        if (v === null || v === undefined) {
            delete env[k];
        } else {
            env[k] = String(v);
        }
    }
    return env;
}

/** Drops whole lines matching `re` from a text stream. */
function lineFilter(re) {
    let rest = '';
    const keep = lines => lines.filter(l => !re.test(l)).map(l => l + '\n').join('');
    return new Transform({
        transform(chunk, enc, done) {
            const lines = (rest + chunk.toString('latin1')).split('\n');
            rest = lines.pop();
            // latin1 keeps every byte as one character, so UTF-8 split across chunks is written back unchanged
            done(null, Buffer.from(keep(lines), 'latin1'));
        },
        flush(done) {
            done(null, rest && !re.test(rest) ? Buffer.from(rest, 'latin1') : null);
        },
    });
}

/**
 * Runs the dump tool into `file`. The password goes into a private temporary file (a MySQL defaults file, a
 * PostgreSQL passfile) that is removed afterwards; it is never on the command line.
 * @param {object} p  tool (from findDumpTool), dialect, password, file, onCancel, conn (host, port, user, ssl,
 *                    schema, tables; MySQL: mariadbServer; PostgreSQL: database, batchSize)
 */
async function runDumpTool(p) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-'));
    const secretFile = path.join(dir, crypto.randomBytes(6).toString('hex') + '.cnf');
    try {
        const setup = toolSetup(p, secretFile);
        fs.writeFileSync(secretFile, setup.secret, { mode: 0o600 });
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(p.file);
            const child = spawn(p.tool.command, setup.args, { stdio: ['ignore', 'pipe', 'pipe'],
                env: childEnv(setup.env) });
            let stderr = '';
            (setup.dropLines ? child.stdout.pipe(lineFilter(setup.dropLines)) : child.stdout).pipe(out);
            child.stderr.on('data', b => {
                stderr += b.toString();
            });
            child.on('error', reject);
            // 'close' comes after stdout ended; the file stream ends once the pipe has drained into it
            child.on('close', code => {
                const done = () => {
                    if (code === 0) {
                        resolve();
                    } else {
                        reject(new Error(`${p.tool.command} failed (exit ${code}): ${stderr.trim().split('\n')
                            .filter(l => !/Using a password/i.test(l)).join(' ').slice(0, 500)}`));
                    }
                };
                if (out.writableFinished) {
                    done();
                } else {
                    out.on('finish', done);
                    out.on('error', done);
                }
            });
            if (p.onCancel) {
                p.onCancel(() => child.kill());
            }
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

module.exports = { dumpSchema, findDumpTool, runDumpTool };
