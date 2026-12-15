'use strict';
// Connection dialog form.
/* global acquireVsCodeApi, document, window */

(function () {
    const vscode = acquireVsCodeApi();
    const form = document.getElementById('form');
    let passwordChanged = false;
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
            row('Name', input('name', m.isNew && !m.nameGiven ? '' : d.name, { placeholder: 'user@host' })),
            row('Host', input('host', d.host)),
            row('Port', input('port', d.port, { type: 'number', min: '1', max: '65535' })),
            row('User', input('user', d.user)),
            row('Password', pw, ''),
            row('', checkbox('savePassword', 'Save password (in the OS keychain via VS Code SecretStorage)',
                d.savePassword)),
            row('Default schema', input('database', d.database)),
            row('Color', select('color', m.colors.map(c => [c, c || 'none']), d.color),
                'Tints the explorer icon, the status bar and console tabs.'),
            row('', checkbox('readOnly', 'Read-only (refuse statements that change data)', d.readOnly)),
            row('', checkbox('production', 'Production (ask before statements that change data)', d.production)),
            section('SSL'),
            row('Mode', select('sslMode', m.sslModes.map(s => [s, sslLabels[s] || s]), d.ssl.mode),
                'Azure Database for MySQL works with "required" or "verify-full" and the default CA bundle.'),
            row('CA file', fileInput('sslCa', d.ssl.ca)),
            row('Client certificate', fileInput('sslCert', d.ssl.cert)),
            row('Client key', fileInput('sslKey', d.ssl.key)),
            section('Options'),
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
        $('initSql').value = d.initSql || '';
        $('production').addEventListener('change', () => {
            if ($('production').checked && !$('color').value) {
                $('color').value = 'red';
            }
        });
        $(m.isNew ? 'name' : 'host').focus();
    }

    function buttons() {
        const b = el('div', { className: 'buttons' });
        const test = el('button', { type: 'button', className: 'secondary', id: 'test' }, 'Test Connection');
        const save = el('button', { type: 'submit', id: 'save' }, 'Save');
        const cancel = el('button', { type: 'button', className: 'secondary' }, 'Cancel');
        test.addEventListener('click', () => {
            showResult(null, 'Connecting…');
            test.disabled = true;
            vscode.postMessage({ type: 'test', def: collect(), password: $('password').value, passwordChanged });
        });
        cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
        b.append(test, el('span', { className: 'spacer' }), cancel, save);
        return b;
    }

    function collect() {
        return {
            ...init.def,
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
            schemaFilter: $('schemaFilter').value,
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
        vscode.postMessage({ type: 'save', def: collect(), password: $('password').value, passwordChanged });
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
