# DB4Code

VS Code extension: a MySQL/MariaDB database tool window (connections, explorer tree, SQL consoles, result grid, table
data editor, completion, table designer, ER diagrams, export/import) modeled on the JetBrains Database tool window.
**Not built yet.** The full requirements, architecture and milestones are in `docs/spec.md`; read it before writing
code, and keep it current when a decision changes.

Sibling project: `../git4code` (same author, same conventions). When in doubt, do what git4code does.

## Basics

- Plain JavaScript (CommonJS, `'use strict'`), no build step, no bundler. VS Code engine `^1.95.0`.
- Runtime dependencies only from the list in `docs/spec.md` §4.4 (`mysql2`, `ssh2`, `sql-formatter`, vendored
  `elkjs`). Adding anything else needs the user's OK.
- `src/` runs in the extension host, `media/` in the webviews; they talk via `postMessage` with `{ type, requestId }`.
- Only `src/extension.js` and the view providers may `require('vscode')`; everything else runs in plain Node so tests
  can load it.

- Published as `mika-techs.db4code` (Marketplace + Open VSX) by `.github/workflows/release.yml`, as in git4code:
  `main` carries `x.y.z-dev`; a push to `main` with entries under `## Unreleased` in `CHANGELOG.md` releases it.
  Every user-visible change gets a changelog entry; never publish by hand.

## Rules that must not break

- PostgreSQL follows after v1: no SQL, quoting, metadata query or driver call outside `src/dialect/`
  (`docs/spec.md` §4.3, checked by `test/dialect-boundary.test.js`).
- Passwords and passphrases live only in `SecretStorage`. Never log, export or put them in error messages.
- `BIGINT`, `DECIMAL` and `BIT` are never converted to JavaScript numbers; dates stay as the server's strings.
- Editing data uses parameterized statements, identifies rows by PK or non-null unique key only, checks
  `affectedRows`, and runs one submit in one transaction.
- Destructive actions (drop, truncate, DML without WHERE, statements on read-only/production connections) ask first
  with a modal that names what is affected.
- Webview CSP: nonce scripts only, no inline handlers, no remote resources. Colors from `var(--vscode-…)` with
  fallback chains.
- Behavior and names follow IntelliJ's Database tool window ("Submit", "Revert", "Open Console", …); no JetBrains
  logos or claims of affiliation.

## Tests

```sh
node --test test/*.test.js        # pure units
node --test test/it/*.test.js     # Docker mysql:8.4 / mariadb:10.11 / postgres:13 / postgres:17, skipped without Docker
```

Add or update a test for every change in `src/`. Webviews are checked by hand in a throwaway profile
(`code --user-data-dir <tmp> --extensions-dir <tmp>`), never in the user's own VS Code windows.

## Style

4-space indentation, single quotes, semicolons, 120 columns. Comments explain why, not what. UI texts and docs in short,
concrete English.
