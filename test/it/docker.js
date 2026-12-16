'use strict';
// Starts throwaway database containers for the integration suites. Suites skip when Docker is not available.

const { execFileSync, spawnSync } = require('child_process');

const PASSWORD = 'db4code-test';

function dockerAvailable() {
    const r = spawnSync('docker', ['info'], { stdio: 'ignore' });
    return r.status === 0;
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

/**
 * Starts `image` with a random host port for `containerPort`; returns { port, stop() }. Waits until `ready(port)`
 * resolves.
 */
async function start(image, env, ready, timeoutMs = 180000, containerPort = 3306) {
    const args = ['run', '-d', '--rm', '-p', `127.0.0.1::${containerPort}`];
    for (const [k, v] of Object.entries(env)) {
        args.push('-e', `${k}=${v}`);
    }
    args.push(image);
    const id = execFileSync('docker', args, { encoding: 'utf8' }).trim();
    const stop = () => spawnSync('docker', ['rm', '-f', id], { stdio: 'ignore' });
    try {
        const portLine = execFileSync('docker', ['port', id, `${containerPort}/tcp`], { encoding: 'utf8' })
            .split('\n')[0];
        const port = Number(portLine.split(':').pop());
        const until = Date.now() + timeoutMs;
        let lastErr;
        while (Date.now() < until) {
            try {
                await ready(port);
                return { port, stop };
            } catch (err) {
                lastErr = err;
                await sleep(1000);
            }
        }
        throw new Error(`${image} did not become ready: ${lastErr && lastErr.message}`);
    } catch (err) {
        stop();
        throw err;
    }
}

const SERVERS = [
    { name: 'mysql:8.4', image: 'mysql:8.4', env: { MYSQL_ROOT_PASSWORD: PASSWORD } },
    { name: 'mariadb:10.11', image: 'mariadb:10.11', env: { MARIADB_ROOT_PASSWORD: PASSWORD } },
];

const PG_SERVERS = [
    { name: 'postgres:13', image: 'postgres:13', env: { POSTGRES_PASSWORD: PASSWORD } },
    { name: 'postgres:17', image: 'postgres:17', env: { POSTGRES_PASSWORD: PASSWORD } },
];

/** Starts a PostgreSQL container and waits until it accepts a login; returns { port, stop() }. */
function startPostgres(server) {
    const pg = require('../../src/dialect/pg');
    return start(server.image, server.env, async port => {
        const c = await pg.connect({ host: '127.0.0.1', port, user: 'postgres', password: PASSWORD,
            database: 'postgres', ssl: { mode: 'disabled' }, connectTimeout: 2000 });
        await c.close();
    }, 120000, 5432);
}

module.exports = { dockerAvailable, start, startPostgres, SERVERS, PG_SERVERS, PASSWORD };
