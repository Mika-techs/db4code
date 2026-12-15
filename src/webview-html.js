'use strict';
// HTML shell for the webviews: nonce scripts only, no inline handlers, no remote resources.

const crypto = require('crypto');

/**
 * @param {object} webview  vscode.Webview
 * @param {(file: string) => string} uri  webview URI of a file in media/
 * @param {{title: string, styles: string[], scripts: string[], body: string}} o
 */
function webviewHtml(webview, uri, o) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const csp = [
        "default-src 'none'",
        `style-src ${webview.cspSource}`,
        `script-src 'nonce-${nonce}'`,
        `img-src ${webview.cspSource} data:`,
        `font-src ${webview.cspSource}`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${o.title}</title>
${o.styles.map(s => `<link rel="stylesheet" href="${uri(s)}">`).join('\n')}
</head>
<body>
${o.body}
${o.scripts.map(s => `<script nonce="${nonce}" src="${uri(s)}"></script>`).join('\n')}
</body>
</html>`;
}

module.exports = { webviewHtml };
