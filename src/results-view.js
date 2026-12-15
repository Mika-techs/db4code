'use strict';
// Results panel (webview view in the bottom panel). The host keeps the events of the current run and the recent
// output messages, so the view can be rebuilt when it is opened later or reloaded.

const vscode = require('vscode');
const { webviewHtml } = require('./webview-html');

const MAX_MESSAGES = 1000;

class ResultsView {
    /**
     * @param {vscode.Uri} extensionUri
     * @param {(msg: object) => void} onMessage  messages from the webview (cancel, reveal, copy)
     */
    constructor(extensionUri, onMessage) {
        this.extensionUri = extensionUri;
        this.onMessage = onMessage;
        this.view = null;
        this.runEvents = [];
        this.messages = [];
        this.settings = {};
    }

    resolveWebviewView(view) {
        this.view = view;
        const media = vscode.Uri.joinPath(this.extensionUri, 'media');
        view.webview.options = { enableScripts: true, localResourceRoots: [media] };
        const uriOf = f => view.webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
        view.webview.html = webviewHtml(view.webview, uriOf, {
            title: 'Results',
            styles: ['common.css', 'grid.css', 'results.css'],
            scripts: ['grid.js', 'results.js'],
            body: '<div id="app"></div>',
        });
        view.webview.onDidReceiveMessage(msg => {
            if (msg.type === 'ready') {
                this.replay();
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
        this.postRaw({ type: 'replay', messages: this.messages, events: this.runEvents });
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

    /** Events of the run: start, result-start, rows, result-end, message, end. */
    post(event) {
        if (event.type === 'run-start') {
            this.runEvents = [];
        }
        if (event.type === 'message') {
            this.messages.push(event);
            if (this.messages.length > MAX_MESSAGES) {
                this.messages.splice(0, this.messages.length - MAX_MESSAGES);
            }
        } else {
            this.runEvents.push(event);
        }
        this.postRaw(event);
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
