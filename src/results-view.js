'use strict';
// Results panel (webview view in the bottom panel). The host keeps every open result (its events, whether it is
// pinned, and how to load it again) and the recent output messages, so the view can be rebuilt when it is opened
// later or reloaded.

const vscode = require('vscode');
const { webviewHtml } = require('./webview-html');
const { ResultStore } = require('./result-store');

class ResultsView {
    /**
     * @param {vscode.Uri} extensionUri
     * @param {(msg: object) => void} onMessage  messages from the webview (cancel, reveal, copy, fetch, …)
     */
    constructor(extensionUri, onMessage) {
        this.extensionUri = extensionUri;
        this.onMessage = onMessage;
        this.view = null;
        this.store = new ResultStore();
        this.settings = {};
    }

    resolveWebviewView(view) {
        this.view = view;
        const media = vscode.Uri.joinPath(this.extensionUri, 'media');
        view.webview.options = { enableScripts: true, localResourceRoots: [media] };
        const uriOf = f => view.webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
        view.webview.html = webviewHtml(view.webview, uriOf, {
            title: 'Results',
            styles: ['common.css', 'grid.css', 'edits.css', 'results.css'],
            scripts: ['grid.js', 'aggregate.js', 'edits.js', 'results.js'],
            body: '<div id="app" data-vscode-context=\'{"preventDefaultContextMenuItems": true}\'></div>',
        });
        view.webview.onDidReceiveMessage(msg => {
            if (msg.type === 'ready') {
                // a reloaded view starts without pending changes
                for (const r of this.store.results.values()) {
                    r.pending = 0;
                }
                this.replay();
            } else if (msg.type === 'pin') {
                this.store.pin(msg.resultId, msg.pinned);
            } else if (msg.type === 'close') {
                this.store.close(msg.resultId);
            } else {
                this.onMessage(msg);
            }
        });
        view.onDidDispose(() => {
            this.view = null;
        });
    }

    replay() {
        this.postRaw({ type: 'settings', settings: this.settings });
        this.postRaw({ type: 'replay', ...this.store.snapshot() });
    }

    setSettings(settings) {
        this.settings = settings;
        this.postRaw({ type: 'settings', settings });
    }

    postRaw(msg) {
        if (this.view) {
            this.view.webview.postMessage(msg);
        }
    }

    /** Events of a run or a fetch: run-start, result-start, result-reset, rows, result-end, message, run-end, … */
    post(event) {
        this.store.add(event);
        this.postRaw(event);
    }

    /** Sends a request to the webview (copy as, record view, …). */
    request(msg) {
        this.postRaw(msg);
    }

    /** Shows the panel without taking focus from the editor. */
    async reveal() {
        if (this.view) {
            this.view.show(true);
            return;
        }
        const editor = vscode.window.activeTextEditor;
        await vscode.commands.executeCommand('db4code.results.focus');
        if (editor) {
            await vscode.window.showTextDocument(editor.document,
                { viewColumn: editor.viewColumn, preserveFocus: false });
        }
    }
}

module.exports = { ResultsView };
