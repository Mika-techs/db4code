'use strict';
// Connection dialog (webview panel in the editor area): edit a definition, test it, save it. The password field is
// never filled from SecretStorage; empty and untouched means "keep the stored one".

const vscode = require('vscode');
const { webviewHtml } = require('./webview-html');
const { normalize, validate, SSL_MODES, COLORS, SSH_AUTH } = require('./connections');
const { testConnection } = require('./session');
const { getDialect, dialects } = require('./dialect');

const open = new Map(); // connection id -> panel

/**
 * @param {object} ctx
 * @param {vscode.Uri} ctx.extensionUri
 * @param {import('./connections').ConnectionStore} ctx.store
 * @param {boolean} ctx.workspaceAvailable
 * @param {(def: object) => void} ctx.onSaved
 * @param {(def: object, fingerprint: string) => Promise<boolean>} ctx.verifyHostKey
 * @param {object|null} def  existing definition, or null / a draft for a new one
 * @param {boolean} isNew
 */
async function openConnectionPanel(ctx, def, isNew) {
    const draft = normalize(def || {});
    if (!isNew && open.has(draft.id)) {
        open.get(draft.id).reveal();
        return;
    }
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
    const title = isNew ? 'New Connection' : `Connection: ${draft.name}`;
    const panel = vscode.window.createWebviewPanel('db4code.connection', title, vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
    open.set(draft.id, panel);
    panel.onDidDispose(() => open.delete(draft.id));
    panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
    const uriOf = f => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
    panel.webview.html = webviewHtml(panel.webview, uriOf, {
        title: 'Connection',
        styles: ['common.css', 'connection.css'],
        scripts: ['connection.js'],
        body: '<form id="form" autocomplete="off"></form>',
    });
    const stored = async kind => (isNew ? undefined : ctx.store.secret(kind, draft.id));
    const hasPassword = (await stored('password')) !== undefined;
    const hasSshPassword = (await stored('sshPassword')) !== undefined;
    const hasSshPassphrase = (await stored('sshPassphrase')) !== undefined;
    const post = msg => panel.webview.postMessage(msg);

    // the password typed so far, or undefined to keep / use the stored one
    const passwordOf = async msg => {
        if (msg.passwordChanged) {
            return msg.password || '';
        }
        return isNew ? '' : (await ctx.store.secret('password', draft.id)) || '';
    };

    panel.webview.onDidReceiveMessage(async msg => {
        try {
            switch (msg.type) {
                case 'ready':
                    post({
                        type: 'init', def: draft, isNew, nameGiven: Boolean(def && def.name), hasPassword,
                        hasSshPassword, hasSshPassphrase, sshAuth: SSH_AUTH,
                        sslModes: SSL_MODES, colors: COLORS, workspaceAvailable: ctx.workspaceAvailable,
                        dialects: Object.values(dialects).map(x => ({ id: x.id, label: x.label,
                            port: x.defaultPort, database: x.defaultDatabase || '' })),
                    });
                    break;
                case 'test': {
                    const d = normalize({ ...msg.def, id: draft.id });
                    const errors = validate(d);
                    if (errors.length) {
                        post({ type: 'test-result', ok: false, text: errors.join(' ') });
                        break;
                    }
                    const dialect = getDialect(d.dialect);
                    try {
                        const sshSecret = async (kind, changed, value) => (changed ? value || ''
                            : (await stored(kind)) ?? undefined);
                        const r = await testConnection(d, await passwordOf(msg), dialect, {
                            secrets: {
                                sshPassword: await sshSecret('sshPassword', msg.sshPasswordChanged, msg.sshPassword),
                                sshPassphrase: await sshSecret('sshPassphrase', msg.sshPassphraseChanged,
                                    msg.sshPassphrase) || undefined,
                            },
                            verifyHostKey: fp => ctx.verifyHostKey(d, fp),
                        });
                        post({ type: 'test-result', ok: true, text: `Connected: ${r.version}` +
                            ` · ${r.cipher ? 'SSL ' + r.cipher : 'not encrypted'} · ${r.ms} ms` });
                    } catch (err) {
                        post({ type: 'test-result', ok: false, text: dialect.describeError(err).message });
                    }
                    break;
                }
                case 'save': {
                    const d = normalize({ ...msg.def, id: draft.id });
                    const errors = validate(d);
                    if (errors.length) {
                        post({ type: 'test-result', ok: false, text: errors.join(' ') });
                        break;
                    }
                    const secrets = {};
                    if (!d.savePassword) {
                        secrets.password = null;
                    } else if (msg.passwordChanged || isNew) {
                        secrets.password = String(msg.password || ''); // '' is a real (empty) password
                    }
                    if (!d.ssh.enabled || !d.ssh.savePassword) {
                        secrets.sshPassword = null;
                        secrets.sshPassphrase = null;
                    } else {
                        if (msg.sshPasswordChanged) {
                            secrets.sshPassword = String(msg.sshPassword || '');
                        }
                        if (msg.sshPassphraseChanged) {
                            secrets.sshPassphrase = msg.sshPassphrase ? String(msg.sshPassphrase) : null;
                        }
                    }
                    const saved = await ctx.store.save(d, secrets);
                    ctx.onSaved(saved);
                    panel.dispose();
                    break;
                }
                case 'cancel':
                    panel.dispose();
                    break;
                case 'pick-file': {
                    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Select',
                        filters: msg.field === 'sshKeyFile' ? undefined
                            : { 'Certificates and keys': ['pem', 'crt', 'cer', 'key'], 'All files': ['*'] } });
                    if (picked && picked[0]) {
                        post({ type: 'file', field: msg.field, path: picked[0].fsPath });
                    }
                    break;
                }
            }
        } catch (err) {
            post({ type: 'test-result', ok: false, text: String(err && err.message || err) });
        }
    });
}

module.exports = { openConnectionPanel };
