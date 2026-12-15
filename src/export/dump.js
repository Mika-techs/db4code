'use strict';
// Dumps a schema (or some tables) into a .sql file: DDL, data as INSERT batches, then views and stored programs.
// Either built in, streaming every table through its own SELECT, or with mysqldump when it is installed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { createWriter } = require('./writers');

/**
 * Built-in dump.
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
    const views = chosen.filter(t => t.kind === 'view');
    const o = p.options;
    const ddl = async (kind, name) => d.unqualifyDdl(await d.showCreate(db, kind, schema, name), schema);
    await out.write(d.dumpHeader(schema, session.serverVersion));
    let rows = 0;
    for (const t of tables) {
        if (p.isCancelled && p.isCancelled()) {
            throw Object.assign(new Error('Cancelled.'), { userCancelled: true });
        }
        if (p.onProgress) {
            p.onProgress(t.name);
        }
        await out.write(`\n-- Table ${t.name}\n\n` + (o.drop ? d.dropTableIfExists(t.name, 'table') + '\n' : '') +
            (await ddl('table', t.name)) + ';\n');
        if (o.data) {
            let writer = null;
            await session.run(p.key, d.selectFrom(schema, t.name), {
                onColumns: columns => {
                    writer = createWriter('sql', columns, { target: d.quoteIdent(t.name), batchSize: o.batchSize },
                        d);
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
        }
    }
    for (const v of views) {
        await out.write(`\n-- View ${v.name}\n\n` + (o.drop ? d.dropTableIfExists(v.name, 'view') + '\n' : '') +
            (await ddl('view', v.name)) + ';\n');
    }
    if (o.programs && !p.tables) {
        const programs = [
            ...(await d.listRoutines(db, schema)).map(r => [r.kind, r.name]),
            ...(await d.listTriggers(db, schema)).map(r => ['trigger', r.name]),
            ...(await d.listEvents(db, schema)).map(r => ['event', r.name]),
        ];
        for (const [kind, name] of programs) {
            await out.write(`\n-- ${kind[0].toUpperCase() + kind.slice(1)} ${name}\n\n` +
                d.delimited(await ddl(kind, name)) + '\n');
        }
    } else if (o.programs) {
        for (const tr of (await d.listTriggers(db, schema)).filter(x => p.tables.includes(x.table))) {
            await out.write(`\n-- Trigger ${tr.name}\n\n` + d.delimited(await ddl('trigger', tr.name)) + '\n');
        }
    }
    await out.write(d.dumpFooter());
    return { tables: tables.length, views: views.length, rows };
}

/** The mysqldump (or mariadb-dump) command on the PATH, with whether it is MariaDB's; null when there is none. */
function findDumpTool() {
    for (const cmd of ['mysqldump', 'mariadb-dump']) {
        const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
        if (r.status === 0) {
            return { command: cmd, mariadb: /mariadb/i.test(r.stdout) };
        }
    }
    return null;
}

/**
 * Runs mysqldump into `file`. The password is written to a private temporary defaults file that is removed
 * afterwards; it is never on the command line or in the environment.
 * @param {object} p  tool ({command, mariadb}), conn (host, port, user, ssl, schema, tables, mariadbServer),
 *                    password, file, onStderr
 */
async function runDumpTool(p) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db4code-'));
    const defaults = path.join(dir, crypto.randomBytes(6).toString('hex') + '.cnf');
    fs.writeFileSync(defaults, p.dialect.dumpToolDefaults(p.password || ''), { mode: 0o600 });
    const args = p.dialect.dumpToolArgs({ ...p.conn, mariadbClient: p.tool.mariadb }, defaults);
    try {
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(p.file);
            const child = spawn(p.tool.command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
            let stderr = '';
            child.stdout.pipe(out);
            child.stderr.on('data', b => {
                stderr += b.toString();
            });
            child.on('error', reject);
            child.on('close', code => {
                out.end(() => {
                    if (code === 0) {
                        resolve();
                    } else {
                        reject(new Error(`${p.tool.command} failed (exit ${code}): ${stderr.trim().split('\n')
                            .filter(l => !/Using a password/i.test(l)).join(' ').slice(0, 500)}`));
                    }
                });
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
