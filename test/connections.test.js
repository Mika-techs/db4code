'use strict';
const test = require('node:test');
const assert = require('node:assert');
const c = require('../src/connections');

function fakes() {
    const state = new Map();
    const secrets = new Map();
    let ws = null;
    return {
        state, secrets,
        globalState: { get: k => state.get(k), update: async (k, v) => state.set(k, JSON.parse(JSON.stringify(v))) },
        secretStorage: {
            get: async k => secrets.get(k),
            store: async (k, v) => secrets.set(k, v),
            delete: async k => secrets.delete(k),
        },
        workspaceFile: { read: () => ws, write: async v => { ws = JSON.parse(JSON.stringify(v)); } },
        ws: () => ws,
    };
}

test('normalize fills defaults and drops unknown fields such as passwords', () => {
    const n = c.normalize({ host: 'db', user: 'u', password: 'secret', ssl: { mode: 'bogus' }, color: 'pink' });
    assert.strictEqual(n.port, 3306);
    assert.strictEqual(n.name, 'u@db');
    assert.strictEqual(n.ssl.mode, 'preferred');
    assert.strictEqual(n.color, '');
    assert.ok(!('password' in n));
    assert.ok(!JSON.stringify(n).includes('secret'));
});

test('validate', () => {
    assert.deepStrictEqual(c.validate(c.normalize({ host: 'h', user: 'u' })), []);
    assert.strictEqual(c.validate(c.normalize({ host: 'h' })).length, 1);
    assert.strictEqual(c.validate(c.normalize({ host: 'h', user: 'u', ssh: { enabled: true } })).length, 1);
});

test('schema filter: globs, excludes, case-insensitive', () => {
    assert.strictEqual(c.schemaVisible('', 'x'), true);
    assert.strictEqual(c.schemaVisible('web_*, crm_dev', 'WEB_dev'), true);
    assert.strictEqual(c.schemaVisible('web_*', 'mysql'), false);
    assert.strictEqual(c.schemaVisible('!mysql, !sys', 'mysql'), false);
    assert.strictEqual(c.schemaVisible('!mysql, !sys', 'web'), true);
});

test('store keeps secrets in SecretStorage only', async () => {
    const f = fakes();
    const store = new c.ConnectionStore(f.globalState, f.secretStorage, f.workspaceFile);
    const saved = await store.save({ name: 'dev', host: 'h', user: 'u', password: 'pw1' }, { password: 'pw1' });
    assert.ok(!JSON.stringify([...f.state.values()]).includes('pw1'));
    assert.strictEqual(await store.secret('password', saved.id), 'pw1');
    assert.strictEqual(store.list().length, 1);
    assert.strictEqual(store.get(saved.id).scope, 'global');

    // moving to the workspace removes the global copy
    await store.save({ ...saved, scope: 'workspace' });
    assert.strictEqual(f.state.get(c.STATE_KEY).length, 0);
    assert.strictEqual(f.ws().connections.length, 1);
    assert.ok(!('scope' in f.ws().connections[0]));
    assert.strictEqual(store.get(saved.id).scope, 'workspace');
    assert.strictEqual(await store.secret('password', saved.id), 'pw1', 'password untouched when not given');

    await store.remove(saved.id);
    assert.strictEqual(store.list().length, 0);
    assert.strictEqual(f.secrets.size, 0);
});

test('Database Client import', () => {
    const json = {
        database: {
            'a1b2c3d4e5f6a7b8c9d0': {
                name: 'web dev', host: 'srv.mysql.database.azure.com', port: 3306, user: 'admin', password: 'pw',
                database: 'web_dev', dbType: 'MySQL', useSSL: true, connectTimeout: 5000, includeDatabases: 'web_dev',
            },
            other: { host: 'pg', port: 5433, user: 'p', dbType: 'PostgreSQL', database: 'app',
                includeDatabases: 'app*' },
            maria: { host: 'm', port: 3307, user: 'r', dbType: 'MariaDB', usingSSH: true,
                ssh: { host: 'jump', port: 22, username: 'me', password: 'sshpw' } },
        },
        nosql: { r: { host: 'redis', port: 6379, dbType: 'Redis' } },
    };
    const found = c.parseDatabaseClientConfig(JSON.stringify(json));
    assert.strictEqual(found.length, 3);
    assert.strictEqual(found[0].def.name, 'web dev');
    assert.strictEqual(found[0].def.dialect, 'mysql');
    assert.strictEqual(found[0].def.ssl.mode, 'required');
    assert.strictEqual(found[0].def.connectTimeout, 5);
    assert.strictEqual(found[0].def.schemaFilter, 'web_dev');
    assert.strictEqual(found[0].password, 'pw');
    assert.ok(!JSON.stringify(found[0].def).includes('pw"'));
    assert.deepStrictEqual([found[1].def.dialect, found[1].def.port, found[1].def.database,
        found[1].def.databaseFilter, found[1].def.schemaFilter], ['postgres', 5433, 'app', 'app*', '']);
    assert.strictEqual(found[2].def.name, 'maria');
    assert.strictEqual(found[2].def.ssh.enabled, true);
    assert.strictEqual(found[2].sshPassword, 'sshpw');
});

test('an empty password survives SecretStorage, which reads empty strings back as undefined', async () => {
    const f = fakes();
    // behave like VS Code: an empty string is not kept
    const real = f.secretStorage.store;
    f.secretStorage.store = async (k, v) => (v === '' ? f.secrets.delete(k) : real(k, v));
    const store = new c.ConnectionStore(f.globalState, f.secretStorage, f.workspaceFile);
    const saved = await store.save({ name: 'local', host: 'h', user: 'root' }, { password: '' });
    assert.strictEqual(await store.secret('password', saved.id), '');
    await store.save(saved, { password: undefined });
    assert.strictEqual(await store.secret('password', saved.id), '', 'undefined keeps the stored secret');
    await store.save(saved, { password: null });
    assert.strictEqual(await store.secret('password', saved.id), undefined, 'null deletes it');
    await store.storeSecret('password', saved.id, '');
    assert.strictEqual(await store.secret('password', saved.id), '');
    assert.throws(() => store.storeSecret('password', saved.id, undefined), TypeError);
});
