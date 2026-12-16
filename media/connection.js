'use strict';
// Connection dialog form.
/* global acquireVsCodeApi, document, window */

(function () {
    const vscode = acquireVsCodeApi();
    const form = document.getElementById('form');
    let passwordChanged = false;
    let sshPasswordChanged = false;
    let sshPassphraseChanged = false;
    let init = null;

    function el(tag, attrs, text) {
        const e = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (k === 'className') {
                e.className = v;
            } else if (typeof v === 'boolean') {
                e[k] = v;
            } else {
                e.setAttribute(k, v);
            }
        }
        if (text !== undefined) {
            e.textContent = text;
        }
        return e;
    }

    function row(label, control, hint) {
        const r = el('div', { className: 'row' });
        const l = el('label', { for: control.id || '' }, label);
        const wrap = el('div', { className: 'control' });
        wrap.append(control);
        if (hint) {
            wrap.append(el('div', { className: 'hint' }, hint));
        }
        r.append(l, wrap);
        return r;
    }

    function input(id, value, attrs) {
        return el('input', { id, value: value == null ? '' : String(value), ...(attrs || {}) });
    }

    function checkbox(id, label, checked) {
        const wrap = el('label', { className: 'check' });
        const box = el('input', { id, type: 'checkbox', checked: Boolean(checked) });
        wrap.append(box, document.createTextNode(' ' + label));
        return wrap;
    }

    function select(id, options, value) {
        const s = el('select', { id });
        for (const [v, label] of options) {
            const o = el('option', { value: v }, label);
            if (v === value) {
                o.selected = true;
            }
            s.append(o);
        }
        return s;
    }

    function fileInput(id, value) {
        const wrap = el('div', { className: 'file' });
        const i = input(id, value, { placeholder: 'none' });
        const b = el('button', { type: 'button', className: 'secondary' }, 'Browse…');
        b.addEventListener('click', () => vscode.postMessage({ type: 'pick-file', field: id }));
        wrap.append(i, b);
        return wrap;
    }

    function section(title) {
        return el('h3', {}, title);
    }

    const $ = id => document.getElementById(id);

    function build(m) {
        const d = m.def;
        const pw = input('password', '', { type: 'password',
            placeholder: m.hasPassword ? 'stored — leave empty to keep' : '' });
        pw.addEventListener('input', () => {
            passwordChanged = true;
        });
        const sslLabels = {
            disabled: 'disabled',
            preferred: 'preferred (SSL if the server offers it)',
            required: 'required (no certificate check)',
            'verify-ca': 'verify-ca (check the certificate)',
            'verify-full': 'verify-full (check certificate and host name)',
        };
        form.replaceChildren(
            el('h2', {}, m.isNew ? 'New Connection' : 'Edit Connection'),
            row('Type', select('dialect', m.dialects.map(x => [x.id, x.label]), d.dialect)),
            row('Name', input('name', m.isNew && !m.nameGiven ? '' : d.name, { placeholder: 'user@host' })),
            row('Host', input('host', d.host)),
            row('Port', input('port', d.port, { type: 'number', min: '1', max: '65535' })),
            row('User', input('user', d.user)),
            row('Password', pw, ''),
            row('', checkbox('savePassword', 'Save password (in the OS keychain via VS Code SecretStorage)',
                d.savePassword)),
            el('div', { id: 'databaseRow' }),
            row('Color', select('color', m.colors.map(c => [c, c || 'none']), d.color),
                'Tints the explorer icon, the status bar and console tabs.'),
            row('', checkbox('readOnly', 'Read-only (refuse statements that change data)', d.readOnly)),
            row('', checkbox('production', 'Production (ask before statements that change data)', d.production)),
            section('SSL'),
            row('Mode', select('sslMode', m.sslModes.map(s => [s, sslLabels[s] || s]), d.ssl.mode),
                'Azure works with "required" or "verify-full" and the default CA bundle.'),
            row('CA file', fileInput('sslCa', d.ssl.ca)),
            row('Client certificate', fileInput('sslCert', d.ssl.cert)),
            row('Client key', fileInput('sslKey', d.ssl.key)),
            section('SSH tunnel'),
            row('', checkbox('sshEnabled', 'Connect through an SSH tunnel', d.ssh.enabled)),
            el('div', { id: 'sshFields' }),
            section('Options'),
            el('div', { id: 'databaseFilterRow' }),
            row('Schema filter', input('schemaFilter', d.schemaFilter, { placeholder: 'e.g. web_*, !mysql' }),
                'Comma-separated patterns, * as wildcard, ! to hide. Empty shows all schemas.'),
            row('Connect timeout (s)', input('connectTimeout', d.connectTimeout, { type: 'number', min: '1' })),
            row('Run at session start',
                el('textarea', { id: 'initSql', rows: '3', placeholder: "SET time_zone = '+00:00';" })),
            row('Store in', select('scope', [['global', 'User settings (all workspaces)'],
                ...(m.workspaceAvailable || d.scope === 'workspace'
                    ? [['workspace', 'This workspace (.vscode/db4code.json)']]
                    : [])],
            d.scope)),
            el('div', { className: 'result', id: 'result' }),
            buttons(),
        );
        buildSsh(m);
        buildDialect(m);
        $('initSql').value = d.initSql || '';
        $('production').addEventListener('change', () => {
            if ($('production').checked && !$('color').value) {
                $('color').value = 'red';
            }
        });
        $(m.isNew ? 'name' : 'host').focus();
    }

    /** Fields that depend on the database type: what "database" means, default port, the database filter. */
    function buildDialect(m) {
        const d = m.def;
        const db = input('database', d.database);
        const filter = row('Database filter', input('databaseFilter', d.databaseFilter || '',
            { placeholder: 'e.g. app_*, !postgres' }), 'Which databases the explorer shows. Empty shows all.');
        $('databaseFilterRow').append(filter);
        let current = d.dialect;
        const show = () => {
            const x = m.dialects.find(o => o.id === $('dialect').value) || m.dialects[0];
            const pg = x.id === 'postgres';
            $('databaseRow').replaceChildren(row(pg ? 'Database' : 'Default schema', db,
                pg ? 'Opened first; the explorer lists all databases of the server.' : ''));
            db.placeholder = x.database;
            $('databaseFilterRow').style.display = pg ? '' : 'none';
            const before = m.dialects.find(o => o.id === current);
            // a port still at the other type's default follows the type
            if (before && before.id !== x.id && String($('port').value) === String(before.port)) {
                $('port').value = x.port;
            }
            current = x.id;
        };
        $('dialect').addEventListener('change', show);
        show();
    }

    function buildSsh(m) {
        const s = m.def.ssh;
        const pw = input('sshPassword', '', { type: 'password',
            placeholder: m.hasSshPassword ? 'stored — leave empty to keep' : '' });
        pw.addEventListener('input', () => {
            sshPasswordChanged = true;
        });
        const pp = input('sshPassphrase', '', { type: 'password',
            placeholder: m.hasSshPassphrase ? 'stored — leave empty to keep' : 'none' });
        pp.addEventListener('input', () => {
            sshPassphraseChanged = true;
        });
        const labels = { password: 'Password', key: 'Private key file', agent: 'SSH agent (SSH_AUTH_SOCK)' };
        $('sshFields').replaceChildren(
            row('SSH host', input('sshHost', s.host)),
            row('SSH port', input('sshPort', s.port, { type: 'number', min: '1', max: '65535' })),
            row('SSH user', input('sshUser', s.user)),
            row('Authentication', select('sshAuth', m.sshAuth.map(a => [a, labels[a] || a]), s.auth)),
            el('div', { id: 'sshPasswordRow' }),
            el('div', { id: 'sshKeyRows' }),
            row('', checkbox('sshSave', 'Save SSH password / passphrase (SecretStorage)', s.savePassword)),
        );
        $('sshPasswordRow').append(row('SSH password', pw));
        $('sshKeyRows').append(row('Key file', fileInput('sshKeyFile', s.keyFile)), row('Passphrase', pp));
        const show = () => {
            $('sshFields').style.display = $('sshEnabled').checked ? '' : 'none';
            $('sshPasswordRow').style.display = $('sshAuth').value === 'password' ? '' : 'none';
            $('sshKeyRows').style.display = $('sshAuth').value === 'key' ? '' : 'none';
        };
        $('sshEnabled').addEventListener('change', show);
        $('sshAuth').addEventListener('change', show);
        show();
    }

    function secrets() {
        return {
            password: $('password').value, passwordChanged,
            sshPassword: $('sshPassword').value, sshPasswordChanged,
            sshPassphrase: $('sshPassphrase').value, sshPassphraseChanged,
        };
    }

    function buttons() {
        const b = el('div', { className: 'buttons' });
        const test = el('button', { type: 'button', className: 'secondary', id: 'test' }, 'Test Connection');
        const save = el('button', { type: 'submit', id: 'save' }, 'Save');
        const cancel = el('button', { type: 'button', className: 'secondary' }, 'Cancel');
        test.addEventListener('click', () => {
            showResult(null, 'Connecting…');
            test.disabled = true;
            vscode.postMessage({ type: 'test', def: collect(), ...secrets() });
        });
        cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
        b.append(test, el('span', { className: 'spacer' }), cancel, save);
        return b;
    }

    function collect() {
        return {
            ...init.def,
            dialect: $('dialect').value,
            name: $('name').value,
            host: $('host').value,
            port: $('port').value,
            user: $('user').value,
            database: $('database').value,
            savePassword: $('savePassword').checked,
            color: $('color').value,
            readOnly: $('readOnly').checked,
            production: $('production').checked,
            ssl: { mode: $('sslMode').value, ca: $('sslCa').value, cert: $('sslCert').value, key: $('sslKey').value },
            ssh: {
                enabled: $('sshEnabled').checked, host: $('sshHost').value, port: $('sshPort').value,
                user: $('sshUser').value, auth: $('sshAuth').value, keyFile: $('sshKeyFile').value,
                savePassword: $('sshSave').checked,
            },
            schemaFilter: $('schemaFilter').value,
            databaseFilter: $('databaseFilter').value,
            connectTimeout: $('connectTimeout').value,
            initSql: $('initSql').value,
            scope: $('scope').value,
        };
    }

    function showResult(ok, text) {
        const r = $('result');
        r.className = 'result' + (ok === true ? ' ok' : ok === false ? ' error' : '');
        r.textContent = text;
    }

    form.addEventListener('submit', e => {
        e.preventDefault();
        vscode.postMessage({ type: 'save', def: collect(), ...secrets() });
    });

    window.addEventListener('message', e => {
        const m = e.data;
        if (m.type === 'init') {
            init = m;
            build(m);
        } else if (m.type === 'test-result') {
            showResult(m.ok, m.text);
            const t = $('test');
            if (t) {
                t.disabled = false;
            }
        } else if (m.type === 'file') {
            $(m.field).value = m.path;
        }
    });
    vscode.postMessage({ type: 'ready' });
})();
