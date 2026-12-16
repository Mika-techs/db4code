# DB4Code: specification

A MySQL/MariaDB and PostgreSQL database tool window for VS Code, modeled on the JetBrains Database tool window and
roughly at the feature level of Database Client (`cweijan.vscode-mysql-client2`), with no features held back behind a
paid license. Target: an editor you can use every day against MySQL 8.x / Azure Database for MySQL Flexible Server,
MariaDB 10.6+ and PostgreSQL 13+ / Azure Database for PostgreSQL Flexible Server.

## 1. Scope

### In scope

- MySQL 8.0/8.4, MariaDB 10.6+ and (since M7) PostgreSQL 13+. Everything database-specific sits behind the
  dialect interface (section 4.3), and nothing outside `src/dialect/` may assume one database.
- Connections, the explorer tree, SQL consoles, result grids, editing table data, completion, DDL and a table
  designer, ER diagrams, export/import, query history, formatting, and safety features.

### Out of scope (non-goals)

- IntelliJ-level SQL analysis: inspections, rename refactoring, data-flow checks.
- SQL embedded in Java/JPQL strings.
- Schema diff and migration generation, and data compare. These could come in a later version.
- NoSQL databases, Redis, SSH terminals, SFTP, Docker: none of the extra tools Database Client bundles.
- Telemetry or online services of any kind.

## 2. Feature requirements

Each area lists what it must do and the **acceptance** check for "done".

### 2.1 Connections

- Fields:
  - name, host, port, user, password, default schema
  - color (tints the console tab, the status bar and the explorer row)
  - read-only flag
  - a filter of which schemas to show
  - connect timeout
  - SQL run at session start (e.g. `SET time_zone`)
- SSL modes: `disabled`, `preferred`, `required`, `verify-ca`, `verify-full`, with optional CA, client certificate
  and key files. Azure Flexible Server works with `required` … `verify-full` and the default CA bundle.
- SSH tunnel: host, port, user, password or private key file (+ passphrase), with a local port forward opened per
  connection.
- Storage:
  - connection definitions go in `globalState`, or in `.vscode/db4code.json` for connections that belong to a
    workspace
  - **passwords and passphrases only in `SecretStorage`**, never in settings, state or log files
- **Test Connection** button in the connection dialog. It reports the server version, the SSL cipher in use, and the
  time taken.
- Import:
  - Database Client export JSON (`database-client-config.json`)
  - IntelliJ `.idea/dataSources.xml` + `dataSources.local.xml` (host, port, schema and user; the password is asked
    for once)
- **Acceptance:** a MySQL dev server on Azure connects over SSL. A
  connection through an SSH tunnel works against a local Docker MySQL. After a VS Code restart, nothing is asked for
  again.

### 2.2 Explorer tree

- Levels: connection → schema → `Tables` / `Views` / `Routines` / `Triggers` / `Events`.
  - Under each table: `Columns` (name, type, nullability, default, key marker), `Indexes`, `Foreign keys`,
    `Triggers`.
- Loads lazily from `information_schema`, with one query per level per schema (not per table).
- Refresh on a connection, a schema or a single table.
- Filter-as-you-type over the loaded tree.
- Go to Table or View… (`Ctrl+Alt+Shift+N`, search icon in the view title) finds a table or view by name across the
  connected databases (decision 59).
- Context actions:
  - Open Table (data editor)
  - New Console
  - Show DDL
  - Copy Name / Copy Qualified Name
  - Generate SELECT / INSERT / UPDATE / DELETE (a submenu, decision 60)
  - Modify Table (designer)
  - ER Diagram
  - Export Data
  - Import Data
  - Truncate / Drop (each confirmed with a modal that names the object)
- Disconnect / Reconnect, with a status icon per connection (connected / connecting / error + tooltip).
- **Acceptance:** opening a schema with 300 tables takes at most 2 queries and stays under 1 s on the dev server.

### 2.3 SQL console

- A console is a `.sql` editor tied to a connection and default schema. The binding is stored per file URI, so normal
  `.sql` files can be tied to a connection too.
  - The status bar item shows and switches connection and schema.
  - CodeLens above each statement: "Run", "Explain".
- Running:
  - `Ctrl+Enter` runs the statement under the cursor (or the selection).
  - `Ctrl+Shift+Enter` runs the whole script.
  - `Alt+Enter` shows the plan of the statement as a tree (decision 55); Explain Plan (Raw) shows the plain
    `EXPLAIN` grid.
- Statement splitter: handles strings, quoted identifiers, `--`, `#` and `/* */` comments, `DELIMITER` lines, and
  `BEGIN … END` bodies.
- Parameters: `:name` / `?` placeholders prompt for values, and the last values are remembered per console.
- Cancel: a stop button runs `KILL QUERY <id>` over a separate control connection.
- Transactions:
  - **Auto** (default) commits each statement. **Manual** opens a transaction, and the status bar shows Commit /
    Rollback and the number of pending statements.
  - When a console with an open transaction is closed, it asks Commit / Rollback (right after the close, see
    decision 18).
- Auto-limit: a `SELECT` without its own `LIMIT` gets `LIMIT <n>` (setting, default 500). Fetching more is a button
  on the result.
- Before `UPDATE` / `DELETE` without `WHERE`, it asks first with a modal.
- On a read-only connection, any non-read statement is refused before it is sent.
- **Acceptance:** a script with a stored procedure using `DELIMITER $$` runs statement by statement. A 60 s
  `SELECT SLEEP(60)` can be cancelled within 1 s.

### 2.4 Results

- A results panel (webview) at the bottom, with one tab per result. Results can be pinned, and the next run reuses
  unpinned tabs.
  - Each tab shows the row count, the time taken and the SQL (with the console line it came from).
  - Messages and errors go to an output tab, with the error position mapped back to the console line where MySQL
    reports one.
- Grid:
  - **virtual scrolling** (100 000 rows at a steady 60 fps)
  - resizable columns, frozen header, row numbers
  - selecting cells, rows or columns, with Shift/Ctrl
- Values:
  - `NULL` shown apart from the text `'NULL'`
  - right-aligned numbers
  - `DECIMAL` / `BIGINT` shown exactly, without going through a JavaScript number
  - dates exactly as the server sends them (zero dates included)
  - JSON collapsed to one line
  - BLOB shown as a hex/size preview (image preview for PNG/JPEG/GIF)
- Sorting and filtering: clicking a header sorts on the server (`ORDER BY`), Ctrl+click adds a second sort. A WHERE
  field above the grid adds to the query and re-runs it, as in IntelliJ.
- Record view: one row shown vertically (a toggle button, see decision 15).
- A value editor for long text, JSON (formatted) and BLOB (load / save file).
- Copy as TSV (default, so it pastes into Excel), CSV, JSON, Markdown table, SQL `INSERT`s, or SQL `IN (…)` list.
- Selected cells show Sum / Avg / Min / Max / Count under the grid, here and in the table editor (decision 56).
- Go to Referenced Row / Show Referencing Rows… follow a foreign key or virtual relation from a cell, here and in
  the table editor (decision 57).
- A result of one table that includes a row key can be edited in place like the table editor (decision 54).
- **Acceptance:** `SELECT` of 100 000 rows × 20 columns scrolls smoothly; `BIGINT UNSIGNED` max and
  `DECIMAL(30,10)` show exactly; copy → paste into LibreOffice Calc keeps the columns.

### 2.5 Editing table data

- Open Table shows a grid over `SELECT * FROM t` with the same WHERE / ORDER BY / paging controls.
- Editing a cell (double-click / F2 / typing), add row, clone row, delete rows, set a value to NULL / DEFAULT.
- Changes wait until submitted and are highlighted: changed cells, new rows, deleted rows struck through.
  - **Submit** (`Ctrl+Enter`) shows the generated statements in a preview and then runs them in one transaction.
  - **Revert** throws the changes away.
- Rows are identified by the primary key, or else a non-null unique key. Without either the grid is read-only, with a
  banner explaining why.
- `UPDATE … WHERE <pk> = ?` uses parameters, never values built into the SQL string. Afterwards it checks
  `affectedRows === 1` and rolls back the whole submit otherwise.
- Edits respect the column type: no saving text into a number column, and JSON is checked before submit.
- Closing a table editor with pending changes asks Submit / Discard (decision 27).
- **Acceptance:** editing, inserting and deleting on a table with a composite PK works; a table without a key cannot
  be edited; a submit where one row was deleted in the meantime rolls back and says which row.

### 2.6 Completion and navigation

- Completes, by position in the statement:
  - keywords
  - schemas, tables and views after `FROM` / `JOIN` / `UPDATE` / `INTO`
  - columns after `SELECT` / `WHERE` / `ON` / `SET` / `ORDER BY`, and after `alias.` / `table.`
  - functions (built-in list for each dialect)
- Alias resolution within the current statement (`FROM tarif t JOIN …` → `t.` completes `tarif` columns), including
  subqueries in `FROM` and CTE names.
- Metadata comes from the explorer cache. Missing schemas load in the background on first use.
- Hover on a table or column shows its type, nullability, default and comment.
- Go to Definition on a table opens its DDL.
- A tolerant tokenizer and context analysis written in this project; no full SQL parser library (section 4.4).
- **Acceptance:** typing `SELECT t. FROM tarif t` with the cursor after `t.` offers only `tarif` columns, within
  50 ms on a cached schema.

### 2.7 DDL and table designer

- Show DDL: `SHOW CREATE TABLE/VIEW/PROCEDURE/FUNCTION/TRIGGER/EVENT` in a read-only SQL editor.
- Table designer (webview) with tabs: Columns, Indexes, Foreign Keys, Options (engine, charset, collation, comment).
  - Applying shows the generated `ALTER TABLE` / `CREATE TABLE` in a preview to run or copy.
  - Never drops and recreates a table to apply a change.
- **Acceptance:** add a column, rename a column, add a composite index and an FK; the preview SQL runs cleanly on
  MySQL 8.4 and MariaDB 10.11.

### 2.8 ER diagram

- From a schema or a selection of tables, with relationships from the declared foreign keys.
- **Virtual relationships**: the user can add relations that are missing as FKs (stored per connection). Many legacy
  schemas have no FKs, which is what made Database Client's diagram useless for such schemas.
- Layered layout with ELK.js (vendored in `media/vendor/`). Tables can be dragged, and positions are saved per
  diagram.
- Zoom/pan, column details on/off, highlight neighbours on hover.
- Export SVG and PNG.
- **Acceptance:** a 150-table schema lays out in under 2 s.

### 2.9 Export and import

- Export a result or table to:
  - CSV (separator, quoting, header, encoding)
  - JSON
  - SQL `INSERT` (with batch size)
  - Markdown
  - No XLSX. TSV copy and CSV export cover spreadsheets.
- Exports stream (`query().stream()`), so a million-row export does not load everything into memory.
- Dump: a schema or tables to a `.sql` file (DDL + data). Uses `mysqldump` if it is on the `PATH` and the user picks
  it; otherwise the built-in generator.
- Import CSV into a table:
  - map columns
  - preview the first 20 rows
  - insert in batches
  - stop or keep going on errors
- Run SQL file: streams a `.sql` file through the statement splitter with a progress bar.

### 2.10 History and formatting

- Query history per connection (SQL, time, duration, row count, success). It can be searched, reopened in a console,
  or used to run a query again. The last 5 000 entries are kept in `globalStorageUri`.
- Format SQL (`Shift+Alt+F` on a console) with `sql-formatter` (MySQL dialect, keyword case set in settings).

### 2.11 Safety

- Read-only connections, enforced in two places: the statement is checked client-side, **and** the session runs
  `SET SESSION TRANSACTION READ ONLY` where the server supports it.
- Connections marked `production` (color red) ask before any statement that changes data.
- Passwords never appear in logs, errors, the output channel or exported configs.
- The output channel `DB4Code` logs SQL with its duration (setting: off / statements / everything), never
  parameter values from data editing.

## 3. Settings (`db4code.*`)

| Setting | Default | |
|---|---|---|
| `resultLimit` | 500 | auto `LIMIT` for SELECTs from the console |
| `pageSize` | 500 | rows per page in the table editor |
| `confirmDmlWithoutWhere` | true | |
| `keywordCase` | `upper` | formatter and completion |
| `history.maxEntries` | 5000 | |
| `log` | `statements` | `off` / `statements` / `all` |
| `nullDisplay` | `<null>` | |
| `dateTimeFormat` | `raw` | `raw` keeps the server string |

## 4. Architecture

### 4.1 Layout (same split as git4code)

| Path | |
|---|---|
| `src/extension.js` | activation, commands, tree/webview providers, status bar |
| `src/connections.js` | connection model, storage, SecretStorage, import |
| `src/session.js` | one live connection: pool, control connection for KILL, transaction state, SSH tunnel |
| `src/dialect/mysql.js` | metadata queries, DDL generation, quoting, type mapping, keywords/functions |
| `src/metadata.js` | metadata cache per connection/schema, invalidated on DDL and on refresh |
| `src/splitter.js` | statement splitter (DELIMITER, comments, strings) |
| `src/completion.js` | statement context, candidates, hover / definition targets (pure, testable) |
| `src/format.js` | Format SQL statement by statement |
| `src/language.js` | completion, hover, definition and formatting providers |
| `src/editing.js` | pending changes → parameterized DML, row identity |
| `src/result-edits.js` | whether a console result can be edited, and how its columns map to the table (pure) |
| `src/navigation.js` | foreign-key targets of a cell and the values to match (pure) |
| `src/dialect/plan.js` | EXPLAIN JSON (MySQL, MariaDB, PostgreSQL) → one plan tree |
| `src/table-editor.js` | table editor tab (host side) |
| `src/designer.js` | table designer tab (host side) |
| `src/erd.js`, `src/erd-model.js` | ER diagram tab (host side) and what it shows (pure) |
| `src/dialect/mysql-ddl.js` | table model, ALTER / CREATE TABLE generation, DROP / TRUNCATE (MySQL) |
| `src/dialect/pg.js` | PostgreSQL: driver (`pg`, `pg-cursor`), catalog queries, statements, editing, vocabulary |
| `src/dialect/pg-ddl.js`, `src/dialect/pg-dump.js` | PostgreSQL table DDL and designer; dump pieces and `pg_dump` |
| `src/dialect/common.js` | statement shape, paging and name quoting shared by both dialects |
| `src/export/*.js` | CSV, JSON, SQL, Markdown writers, file output, streaming export, dump |
| `src/csv.js`, `src/csv-import-panel.js` | CSV parser and import (pure), import tab |
| `src/sqlfile.js` | Run SQL File, in chunks |
| `src/ssh.js` | SSH tunnel |
| `src/history.js` | query history store |
| `media/grid.js`, `media/grid.css` | virtual grid, shared by results, table editor and import preview |
| `media/edits.js`, `media/edits.css` | pending-change editor, shared by the table editor and editable results |
| `media/aggregate.js` | exact sums and averages of selected cells (also loaded by tests) |
| `media/results.js`, `media/table-editor.js`, `media/designer.js`, `media/erd.js`, `media/connection.js` | webviews |
| `media/vendor/` | `elk.bundled.js`, nothing else unless agreed |
| `test/` | `node:test` suites |

As in git4code, only `src/extension.js` and the view providers `require('vscode')`. Everything else runs in plain
Node so the tests can load it.

### 4.2 Extension host ↔ webview protocol

- `postMessage` with `{ type, requestId, … }`. Results stream to the grid in chunks of 1 000 rows (`rows-chunk`)
  rather than as one message, so the UI stays responsive.
- The extension host keeps the full result for the active tab; the grid asks for row ranges when it scrolls
  (`get-rows {from, to}`) once a result exceeds 10 000 rows.
- Webview CSP: nonce scripts only, no inline handlers, no remote resources. Colors only from `var(--vscode-…)` with
  fallback chains.

### 4.3 Dialect interface

```js
{
    quoteIdent(name), quoteString(s),
    listSchemas(session), listTables(session, schema), listColumns(session, schema),
    listIndexes(session, schema), listForeignKeys(session, schema), listRoutines(session, schema),
    showCreate(session, kind, schema, name),
    killQuery(control, connectionId),
    limitClause(sql, n), isReadOnlyStatement(tokens),
    // table editor (M3)
    editKind(column), checkValue(column, text), paramValue(column, text),
    insertRow / updateRow / deleteRow(schema, table, …) -> { sql, values }, previewSql(sql, values),
    beginStatement(), commitStatement(), rollbackStatement(),
    // M8
    explainPlan(sql), parsePlan(json) -> { root, maxCost },
    insertTemplate / updateTemplate / deleteTemplate(schema, table, …), matchCondition(pairs),
    keywords, functions, typeMapping
}
```

MySQL and MariaDB share `mysql.js` and differ only by flags read from `SELECT VERSION()`. PostgreSQL is `pg.js`; it
adds `listDatabases`, `listSequences`, `hasDatabases` and `schemaFolders`, and `setAutocommit` returns null (decision 48).
`listSchemas` marks system schemas (`system: true`) on both.

The interface is enforced strictly (it was from M1 on, before PostgreSQL arrived):

- No SQL text, identifier quoting, `information_schema` query, type name or driver call outside `src/dialect/`.
  Splitter, completion, editing and exporters get keywords, quoting and type info from the dialect object.
- Driver access (`mysql2`, `pg`) only in `src/dialect/` behind `connect()` / `query()` / `execute()` /
  `change()` / `close()`.
- Things PostgreSQL needs that MySQL lacks are already in the model, even if MySQL leaves them empty: a
  database → schema level, sequences, `RETURNING`, and `$1` placeholders.
- A test (`test/dialect-boundary.test.js`) fails when `src/` outside `src/dialect/` requires a driver or contains
  backtick-quoted identifiers, `information_schema` or PostgreSQL catalog names.

### 4.4 Dependencies

git4code ships with no dependencies; that is not realistic here, so the rule is: **runtime dependencies only from
this list**, no bundler, and `node_modules` goes into the `.vsix` (`vsce package` without `--no-dependencies`).

| Package | Why | Notes |
|---|---|---|
| `mysql2` | MySQL protocol, SSL, streaming, prepared statements | `supportBigNumbers: true`, `bigNumberStrings: true`, `decimalNumbers: false`, `dateStrings: true`, `typeCast` for BIT/BLOB |
| `ssh2` | SSH tunnels | optional native crypto is not needed |
| `sql-formatter` | Format SQL | pinned exactly (15.10.0); used only in `src/dialect/` |
| `pg`, `pg-cursor` | PostgreSQL protocol, SSL, cursors for streaming | pinned exactly (8.23.1, 2.22.1), pure JavaScript; every type parser returns the server's text except `bytea` (Buffer) and `bool` (`true` / `false`) |
| `elkjs` | ER layout | vendored as `media/vendor/elk.bundled.js` (webview) |

Rejected: `dt-sql-parser` / ANTLR grammars (MBs, slow cold start; a tolerant tokenizer is enough for completion),
AG Grid / Glide (license or React dependency; one virtual grid shared everywhere is less than either costs), `knex` /
ORMs.

### 4.5 Data correctness rules

- Never turn `BIGINT`, `DECIMAL` or `BIT` into a JavaScript number. They stay strings (or `Buffer` for BIT) end to
  end.
- Dates stay as the server's string (`dateStrings: true`). There is no time zone conversion anywhere in the
  extension.
- Connection charset `utf8mb4`. `BINARY` / `VARBINARY` / `BLOB` stay `Buffer`, shown as hex + size.
- PostgreSQL: `int8`, `numeric`, `money`, dates, times, intervals, JSON and arrays stay the server's text; `bytea` is a
  `Buffer`. The session time zone is the server's.
- Editing always uses parameterized statements; identifiers go through `quoteIdent`.

## 5. Testing

- `node --test test/*.test.js` for everything pure: splitter, completion context, DML generation, DDL generation,
  exporters, dialect type mapping.
- Integration suites (`test/it/*.test.js`) against Docker `mysql:8.4`, `mariadb:10.11`, `postgres:13` and
  `postgres:17`, started by the suite and
  skipped when Docker is missing. They cover metadata loading, round-trips of editing and type correctness (a fixture
  table with every MySQL type and its edge values: max unsigned BIGINT, zero dates, utf8mb4 emoji, NULL vs `'NULL'`).
- Webviews: manual check in a throwaway profile (`code --user-data-dir <tmp> --extensions-dir <tmp>`), as in
  git4code. Grid performance is checked against a 100 000-row fixture.

## 6. Milestones

Times are rough, assuming Claude writes the code and the user tests between milestones.

| # | Content | Done when |
|---|---|---|
| M1 | Connections (SSL, SecretStorage, test, Database Client import), explorer tree, console with splitter, read-only result grid, cancel, history | can query a MySQL dev server every day |
| M2 | Virtual grid hardening, sort/WHERE filter, record view, value editor, copy formats, multiple result tabs, auto-limit, transactions, `:name` / `?` parameters | can replace Database Client for reading |
| M3 | Table editor with pending changes + submit preview, safety features (read-only, production, DML without WHERE) | can edit data safely |
| M4 | Completion with alias resolution, hover, Go to Definition, formatter | writing SQL is faster than in Database Client |
| M5 | Show DDL, table designer, Truncate / Drop in the explorer, ER diagram with virtual relations, SVG/PNG export | – |
| M6 | Export/import (CSV, JSON, SQL, dump, CSV import, run SQL file), SSH tunnel, IntelliJ dataSources import | feature parity with the "daily driver" level → v1.0.0 |
| M7 | PostgreSQL dialect (after v1): every v1 feature on PostgreSQL 13+, database level in the explorer | works against Azure Database for PostgreSQL |
| M8 | IntelliJ parity for daily use: foreign-key navigation, Go to Table or View, visual explain, sums of selected cells, Generate INSERT / UPDATE / DELETE, editing console results | the IntelliJ features used most every day are there |

**Candidates after M8** (IntelliJ has them, nothing decided yet; non-goals in section 1 stay non-goals): Find Usages
of a table; connection folders; users and grants editor; live templates; create dialogs for views, routines and
triggers, and editing their DDL in place; session / process list; client-side filter and pivot; comparing two
results; charts; extractor scripts; XLSX / HTML / XML export (decision 4 says no XLSX); copying tables between
connections; `pg_restore` of custom-format dumps; Explain Analyze as a tree; diagram extras (notes, saved views);
IAM / Kerberos login; keep-alive pings; other databases (SQLite, SQL Server).

## 7. Decisions

1. **Publishing:** public on the VS Code Marketplace and Open VSX as `mika-techs.db4code`, like git4code: the
   release workflow publishes with trusted publishing (OIDC) when a push to `main` has changelog entries under
   `## Unreleased`. The first version, 0.1.0, went to Open VSX by hand once, because Open VSX registers a trusted
   publisher only for an extension that exists.
2. **Name:** `db4code`.
3. **Results:** in the bottom panel, like IntelliJ, not in editor tabs.
4. **No XLSX export.**
5. **PostgreSQL:** yes, after v1. The dialect interface is enforced strictly from M1 on (section 4.3).
6. **Public key retrieval:** mysql2's `allowPublicKeyRetrieval` is set only when the connection is not encrypted
   (`disabled`, or `preferred` falling back to plain). Without it, `caching_sha2_password` (the MySQL 8 default)
   cannot log in without TLS; with TLS it is not needed.
7. **One connection per console:** each console has its own server connection, so the current schema and an open
   transaction belong to that console. Each live connection also keeps one metadata connection (explorer,
   completion) and one control connection for `KILL QUERY`.
8. **Console files:** new consoles are `.sql` files in the extension's global storage
   (`consoles/<connection>-<id>/console[_N].sql`). Bindings of files to connection and schema live in `globalState`.
9. **SSH in the dialog:** the connection model has the SSH fields from M1 on; the dialog and the tunnel came in M6
   (decision 43).
10. **Empty passwords:** SecretStorage reads an empty string back as "nothing stored", so a saved empty password is
    stored as a marker and read back as `''`.
11. **verify-full:** mysql2 ignores `checkServerIdentity` and checks the host name only with `ssl.verifyIdentity`,
    and only when the host is a name. `verify-full` sets `verifyIdentity: true` and refuses an IP address with a clear
    error before connecting; `verify-ca` sets `verifyIdentity: false`. Checked against Azure Flexible Server
    (2026-12-15): `required`, `verify-ca` and `verify-full` work with the default CA bundle.
12. **Sort and filter on the server (M2):** sorting uses column positions (`ORDER BY 2 DESC`), so duplicate and
    computed column names need no quoting. A sort alone replaces the query's own top-level `ORDER BY`. The WHERE
    filter, and a sort of a query that has its own `LIMIT`, wrap the query as a derived table
    (`SELECT * FROM (…) AS q WHERE … ORDER BY …`); MySQL refuses derived tables with duplicate column names, so the
    error then says to add aliases. Only a plain SELECT (one result set, no `INTO` / `FOR UPDATE`) can be sorted,
    filtered or paged. The sort arrow sits at the right of the header (as in DataGrip); clicking the header itself
    still selects the column.
13. **Fetch more** runs the statement again with `LIMIT n OFFSET k` on the console's connection and appends the rows.
    Without an `ORDER BY` the server may return rows in a different order, as in IntelliJ.
14. **Result tabs:** a new run replaces the tabs that are not pinned. Tabs can be pinned, closed (×, middle-click),
    and keep how to load themselves again (console, statement, sort, filter) on the host.
15. **Record view** is a button and a context-menu entry, not `Ctrl+Q`: VS Code forwards key presses from webviews to
    its own key bindings, and `Ctrl+Q` quits VS Code on Linux and Windows. In the record view Up / Down move between
    rows and Escape returns to the grid.
16. **Opening values (M2, read-only):** double-click or `Shift+Enter` opens a cell. Text opens in a read-only editor
    (`db4code-value:`), JSON indented by a formatter that never parses numbers. Bytes offer Open Image (written to
    global storage and opened in VS Code's image preview), Save to File…, Open as Hex and Open as Text. Full byte
    values stay on the host (up to 64 MB in total, oldest first out); the webview gets a 32-byte preview. Loading a
    value from a file is editing and came with M3 (decision 28).
17. **Copy As** (context menu): TSV, TSV with header, CSV, JSON, Markdown, SQL `INSERT`s, SQL `IN` list. The host
    formats; SQL literals and names come from the dialect. Numbers stay exact text, also in JSON.
18. **Transactions** are per console. Manual mode runs `SET autocommit = 0` on that console's connection; the
    status bar shows the mode, Commit (with the number of statements that changed data) and Rollback. In Auto mode
    an explicit `START TRANSACTION` / `BEGIN` is tracked the same way. DDL and other implicit-commit statements reset
    the count. VS Code cannot stop a tab from closing, so closing a console with an open transaction asks right
    after (Commit / Rollback; no answer rolls back) and keeps the connection open until then. Disconnect asks too.
19. **Parameters:** `:name` and `?` (numbered `?1`, `?2` … per statement) prompt for SQL text (`42`, `'text'`,
    `NULL`) that replaces the placeholder, like IntelliJ. Values are remembered per console. `CREATE` statements are
    never scanned (procedure labels look like `:name`).
20. **Clipboard from the results grid:** copying uses the webview's native `copy` event (as copying in an editor
    does): Ctrl+C fills it directly; "Copy As" formats on the host, hands the text to the webview and runs
    `editor.action.clipboardCopyAction`, which fires that event. `vscode.env.clipboard.writeText` from the extension
    host did not reach the system clipboard on Wayland (2026-12-15) and is only the fallback.
21. **Table editor (M3)** is an editor tab (webview panel), one per table: Open Table on an open table shows its tab.
    Each tab has its own server connection, so loading and submitting never wait for a console. Paging works like
    results: `db4code.pageSize` rows, then Fetch more; sort and WHERE run on the server. The query names the columns
    from the metadata, so sort positions and edited columns always match. Pending changes live in the webview,
    which mirrors them to the host for decision 27. Reloading, sorting or filtering over pending changes asks first.
22. **Row identity:** the primary key, else the shortest unique key whose columns are all NOT NULL (keys over
    expressions do not count). Without one, and for views and read-only connections, the editor is read-only with a
    banner saying why. Generated and spatial columns cannot be edited; auto-increment and generated columns start as
    `<default>` in new and cloned rows.
23. **Submit** runs deletes first (a new row may reuse a deleted key), then updates, then inserts, all between
    `START TRANSACTION` and `COMMIT` on the editor's connection. Values go as server-side prepared statements
    (mysql2 `execute`, released after each statement), never into the SQL text, and never into the log. Each
    statement must report exactly one affected row; mysql2 sets `CLIENT_FOUND_ROWS`, so an UPDATE to the same value
    still counts as one. Anything else, or an error, rolls back the whole submit; the message names the row with its
    key values and the grid selects it, and the pending changes stay. After a successful submit the editor reloads
    as many rows as it had.
24. **Submit preview** is a modal dialog in the webview, not a VS Code message box (long statement lists need a
    scrolling text). It shows every statement with its values written in for reading, plus Copy SQL. On a production
    connection it says so and focuses Cancel; the preview is that connection's confirmation, there is no second
    modal. `Ctrl+Enter` in the dialog submits, Escape cancels.
25. **Value checks** are done by the dialect on the host before the preview, from the column type: whole numbers
    with their range (checked as BigInt, never as a JavaScript number), DECIMAL digits, floats, dates and times in
    the server's format, JSON (parsed only to check; the text is sent), ENUM / SET members, CHAR / VARCHAR length.
    The server still has the last word. BIT values are typed as a number, `b'0101'` or `0x1f` and sent as bytes.
    Text cells take what is typed (an empty cell is `''`); NULL and DEFAULT are separate actions.
26. **Table editor keys** follow IntelliJ where VS Code lets them through: double-click, `F2`, `Enter` or typing
    edits (Enter / Tab / Escape close the cell editor, Shift+Enter adds a line break), `Shift+Enter` opens the value,
    `Delete` marks the selected rows (again: unmarks), `Alt+Insert` adds a row, `Ctrl+D` clones, `Ctrl+Alt+N` /
    `Ctrl+Alt+D` set NULL / DEFAULT, `Ctrl+Alt+Z` reverts the selection, `Ctrl+Enter` submits. Reload is a button
    only: `F5` and `Ctrl+R` are VS Code's own keys and reach VS Code from a webview (decision 15). Pasted TSV fills
    cells from the cursor; one pasted value fills the whole selection.
27. **Closing a table editor with pending changes:** VS Code cannot stop a tab from closing, so it asks right after
    (Submit / Discard; no answer discards), as with transactions (decision 18). Submit then runs without the
    preview, after the same value checks.
28. **Load from File…** (context menu, or the value picker of a BLOB / NULL cell) loads bytes into binary columns
    and UTF-8 text into other columns, up to 64 MB. Loaded bytes stay in the editor (not the BlobStore, which may
    drop old values) until submit or reload. Byte keys and unchanged byte values are resolved from the preview when
    it is complete, else from the BlobStore.
29. **Completion (M4)** looks at the statement around the cursor only. It finds the query scope (subqueries in
    parentheses), the tables that scope sees (FROM / JOIN / UPDATE / INTO, with aliases, CTEs and derived tables;
    outer scopes too, for correlated subqueries), and what fits at the cursor: tables and schemas after FROM / JOIN /
    UPDATE / INTO / TABLE and after a comma in FROM; columns of all tables in scope, aliases, functions and keywords
    in SELECT / WHERE / ON / SET / BY / HAVING / USING and inside parentheses; `x.` completes the columns of alias or
    table `x`, or the tables of schema `x`; `s.t.` the columns of `s.t`. The same column in two joined tables shows
    twice, with its table. Names are inserted quoted only when they need it; keywords follow `db4code.keywordCase`.
    Nothing is offered inside strings and comments.
30. **Metadata for completion** comes only from a connected session, so typing never asks for a password. Levels
    already loaded answer at once; a missing one starts loading and is waited for up to 400 ms, otherwise the list
    is marked incomplete and VS Code asks again on the next key.
31. **Hover** on a column shows type, nullability, default, key, extra and comment; on a table its engine, row
    estimate, comment and columns. **Go to Definition** on a table or view opens its DDL, on a column the table's DDL
    at that column. Columns of CTEs and derived tables have neither.
32. **Format SQL** (Format Document / Format Selection, `Shift+Alt+F`) runs sql-formatter (MySQL or MariaDB by the
    server's flavor, tab size from the editor) on each statement separately. Text between statements, `DELIMITER`
    lines, stored program bodies and statements it cannot parse stay as they are; `:name` and `?` are kept.
    sql-formatter is pinned to 15.10.0: 15.10.1 had been out for one day when it was added.
33. **Truncate / Drop (M5)** are in the explorer context menu for tables (Truncate) and for schemas, tables, views,
    routines, triggers and events (Drop), also for a multi-selection. The modal names the object (or lists them),
    says what is lost and that it cannot be undone, and mentions a production connection. Read-only connections
    refuse. The statements run on a separate connection of the session, then the explorer reloads that schema.
34. **Table designer** (Modify Table…, New Table…) is an editor tab with Columns, Indexes, Foreign Keys and Options.
    The table is loaded fresh from `information_schema` (four queries for that table). Defaults are kept as SQL
    text: MariaDB reports them as SQL, MySQL as bare values, which are quoted by type, and expression defaults go
    in parentheses. Only changed items produce clauses: a renamed column `RENAME COLUMN`, a changed one `MODIFY` /
    `CHANGE COLUMN` with its full definition (COLLATE only when it differs from the table's, ON UPDATE,
    AUTO_INCREMENT, INVISIBLE, COMMENT); a renamed index `RENAME INDEX`, a changed index or foreign key is dropped
    and added again. Foreign keys are dropped in a first statement and added in a last one, so the columns and
    indexes between can change. Existing columns keep their position; new ones go `AFTER` the column before them.
    Generated columns and indexes with expression parts can only be renamed or dropped here. Indexes and foreign
    keys that still name a renamed column by its old name follow the rename (the server does the same). A table is
    never dropped and created again.
35. **Applying a design** shows the statements in a dialog (Execute, Copy SQL, Open in Console). They run one after
    the other; DDL commits each, so after a failure the statements before it stay applied, which the message says.
    The designer reloads the table afterwards. Production connections are named in the dialog; read-only ones
    cannot apply.
36. **ER diagram** (schema, Tables folder, or tables in the explorer): a schema shows all its tables, one table shows
    itself and the tables it references or is referenced by, several tables show those. Relations are the declared
    foreign keys inside the schema plus virtual relations. ELK (layered) places tables once; positions are then kept
    per diagram (connection, schema and the set of tables) in `globalState`, tables can be dragged, new tables are
    placed right of the others, and Re-layout starts over. Each relation runs from a port at the referencing column
    (right edge) to one at the referenced column (left edge); ELK routes them orthogonally between the layers, so
    lines go round tables instead of through them, and relations to the same key share a trunk. These routes are
    saved with the positions and used while both tables of a relation stay where ELK put them and the column mode is
    the same; a relation of a table moved by hand gets a simple three-segment route instead, so dragging needs no new
    layout. Switching the column mode lays an untouched diagram out again. Columns: all / keys only / none; hovering a
    table dims everything that is not related to it.
37. **Virtual relations**: Add Relation… asks for the table, its column(s), the referenced table and as many
    referenced columns; they are kept per connection in `globalState` and drawn dashed. A selected virtual relation
    is removed with Remove Relation or Delete.
38. **Export** writes the diagram as SVG (colors written into the elements, so it looks like the screen in the
    current theme) or PNG (the SVG drawn on a canvas at 2×, at most 16 000 px a side). elkjs 0.12.2 is vendored as
    `media/vendor/elk.bundled.js` with its EPL-2.0 license. Measured (2026-12-15): 150 tables lay out in about
    0.2 s in VS Code.
39. **Export (M6)** (Export Data… on a table or view, Export… in the results grid) streams the rows on a connection of
    its own; the driver connection pauses while the file catches up, so a million rows never sit in memory. Formats:
    CSV (separator, header, quote every value or only where needed, CRLF), JSON (an array of objects; numbers as the
    server's digits; a repeated column name gets a suffix), SQL INSERT statements (rows per statement) and Markdown.
    Bytes are written as `0x…` hex (SQL: `X'…'`). Encodings: UTF-8, UTF-8 with BOM (Excel), ISO-8859-1 (characters
    it lacks become `?`). The choices are remembered. A result of a plain SELECT is run again in full with its sort
    and filter; other results export the rows they hold.
40. **Dump to SQL File…** (schema, tables; PostgreSQL: decision 53): built in, or with mysqldump / mariadb-dump when it
    is on the PATH and chosen. The built-in dump writes `SET NAMES`, `FOREIGN_KEY_CHECKS = 0`, then per table `DROP
    TABLE IF EXISTS` (optional), `SHOW CREATE TABLE` and the data as INSERT batches, then views, then routines, triggers
    and events in `DELIMITER ;;` blocks. Schema names are taken out, so the file restores into any schema; DEFINER
    clauses stay as the server wrote them. mysqldump gets the password in a private temporary defaults file that is
    removed afterwards, never on its command line; the SSL mode is passed on (MariaDB's tool has other flags),
    `--column-statistics=0` is added against MariaDB, and through an SSH tunnel it connects to a local port forward
    (verify-full becomes verify-ca there, since the certificate does not name 127.0.0.1).
41. **Run SQL File…** (connection or schema in the explorer, or a .sql file in the file explorer) reads the file in
    1 MB pieces and runs each complete statement; the rest waits for the next piece, and a `DELIMITER` in effect at
    the cut is carried over. MySQL's executable comments (`/*! … */`, MariaDB `/*M! … */`) count as statements,
    since mysqldump writes `SET` statements and triggers that way. On an error it asks Continue / Continue on All
    Errors / Stop and names the line. A production connection is asked about first; a read-only one refuses
    changing statements. The summary goes to the Output tab of the results panel.
42. **Import Data from CSV…** (table) opens an import tab: the separator and a header row are guessed from the first
    64 KB, table columns are mapped to CSV fields by header name (else by position), auto-increment and generated
    columns are left out, and the first 20 rows are previewed in the grid as the table will get them. Rows go in as
    parameterized multi-row INSERTs (at most 65 535 placeholders per statement), each batch committed on its own. A
    failing batch is tried again row by row: "skip" goes on and lists the failing lines (up to 100), "stop" ends at
    the first failing row, keeping the rows before it. Values are not converted: the server decides (a decimal
    comma fails, with the line named). Production connections are asked about; read-only ones refuse.
43. **SSH tunnel** (ssh2, without its optional native modules): one SSH client per live connection; every database
    connection gets its own forwarded channel as its socket, so TLS still checks the database host name, and each
    connect attempt opens a new channel (SSL "preferred" may try twice). Authentication: password, private key file
    (a passphrase is asked once when the key is encrypted and none is stored) or the SSH agent. Passwords and
    passphrases live in SecretStorage. The server's host key is trusted on first use after the user compares the
    fingerprint; it is kept per host and port, and a different key later is shown as a warning and refused unless
    accepted again.
44. **Import from IntelliJ** reads `.idea/dataSources.xml` and `dataSources.local.xml` with a small tolerant reader:
    MySQL and MariaDB JDBC URLs give host, port and schema (and `sslMode` / `useSSL`), the local file gives the user
    and the introspected schemas (as the schema filter). Passwords are not in these files and are asked on the
    first connect. SSH settings live in the IDE, not the project, and are not imported.
45. **PostgreSQL (M7)** uses `pg` and `pg-cursor` (pure JavaScript, pinned). Every v1 feature works on it. The
    connection dialog gets a Type (MySQL / MariaDB, PostgreSQL), which sets the default port (3306 / 5432). For
    PostgreSQL the "Default schema" field is the **Database** opened first (default `postgres`).
46. **Database level:** a PostgreSQL connection reaches one database only, so the explorer shows connection →
    databases (all that allow connections, without templates, filtered by the new **Database filter**) → schemas.
    Each database gets its own session (metadata, consoles, control connection), created on first use. The
    session of the connection's database is the main one; the others borrow its password and SSH tunnel, so the
    password is asked once. Disconnect closes them all. Console bindings, results, history, table editors, designers,
    ER diagram positions and virtual relations remember the database. Choosing a target for a console asks for the
    database first, then the schema.
47. **Schemas on PostgreSQL:** a console bound to a schema runs `SET search_path TO "schema", public` (public stays
    on the path, where extensions usually live); without a schema the server's search_path applies. A
    `SET search_path TO x` run by the user moves the binding to `x`, as `USE` does on MySQL. System schemas
    (`pg_catalog`, `information_schema`) are listed last; `pg_toast` and temporary schemas are left out.
48. **Transactions on PostgreSQL:** there is no autocommit switch, so Manual mode sends `BEGIN` before a statement
    whenever the server reports no open transaction (from ReadyForQuery); switching back to Auto commits what is open.
    DDL is transactional, so nothing counts as an implicit commit. Cancel runs `pg_cancel_backend` on the control
    connection. Read-only connections run `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` and refuse
    statements that would switch the session back to read-write.
49. **Results on PostgreSQL** are read through a cursor in batches, so exports wait for the file as on MySQL. Result
    columns name their table by OID; table and type names are looked up once on the metadata connection. Errors
    show `[SQLSTATE] message` plus detail and hint, and the line from the error position. Statements with a
    data-modifying CTE are never paged, sorted or filtered (that would run them again); `LIMIT`, `OFFSET` and
    `FETCH FIRST` count as the query's own limit.
50. **Explorer objects on PostgreSQL:** Tables (with partitioned and foreign tables), Views (with materialized
    views), Routines (functions and procedures, overloads told apart by their argument types; functions that belong
    to an extension are left out), Triggers and Sequences. DDL of views, routines, triggers and sequences comes from
    the server's `pg_get_*def` functions.
51. **Editing on PostgreSQL:** parameters are `$1 … $n` of unnamed prepared statements; a row without changed
    columns is inserted with `DEFAULT VALUES`. Enum columns offer their labels, booleans true / false. Identity and
    `serial` columns count as auto-increment; generated columns cannot be edited. A partial unique index does not
    identify rows. In consoles, `$1` asks for its value like `?`.
52. **Designer on PostgreSQL:** the same tab; Identity (`ALWAYS` / `BY DEFAULT`) replaces auto-increment, indexes
    have a method (btree, hash, gist, gin, spgist, brin), Engine and Collation are not shown, and new columns are
    appended (there is no `AFTER`). A changed type gets `USING column::type`. Unique indexes become UNIQUE
    constraints unless they were plain indexes or need more than a constraint can say. Indexes with expressions,
    `WHERE`, `INCLUDE` or operator classes, and generated columns, can only be renamed or dropped. CHECK and EXCLUDE
    constraints appear in the DDL but are left alone. PostgreSQL DDL is transactional, so Apply runs all statements in
    one transaction: a failure rolls everything back (decision 35 describes MySQL). Table DDL (Show DDL, dump) is put
    together from the catalog: columns, constraints, partitioning, storage options, indexes and comments, with
    other tables always named with their schema.

53. **Dump on PostgreSQL:** the built-in dump writes `SET` lines (`check_function_bodies = false`, so functions may
    use tables created later), then `DROP … IF EXISTS … CASCADE` for everything first (optional), then enum and
    domain types the tables use, sequences, tables without foreign keys and their data, sequence values and
    `OWNED BY`, the foreign keys, routines, views in dependency order, and triggers. Generated columns are left out
    of the INSERTs; `GENERATED ALWAYS` identity columns are switched to `BY DEFAULT` while their rows go in. Schema
    names are taken out as on MySQL, so the file restores into the schema it is run in. Not dumped: composite and
    range types, extensions, and foreign keys of chosen tables that point to tables outside the selection still
    need those tables. pg_dump runs with `--column-inserts` (and `--rows-per-insert` from version 12),
    `--no-owner --no-privileges`, the password in a private passfile (`PGPASSFILE`) and the SSL mode in
    `PGSSLMODE`; its file keeps the schema name and restores into that schema. A pg_dump older than the server
    is refused before it starts, since pg_dump cannot dump newer servers.
54. **Editing console results (M8):** a sortable SELECT whose columns all come from one table (by the driver's
    column origin), which includes a row key (decision 22) and is not a view or on a read-only connection, gets the
    table editor's tools: + / − / Submit / Revert above the grid, the same keys, value checks and preview. Columns
    computed by the query, and a table column selected twice, stay read-only and say why. Otherwise a banner names
    the reason (for a missing key: which columns to add to the query). Submit runs on its own connection of the
    session (not the console's, so a manual transaction there is not touched), in one transaction, then runs the
    result again with its sort and filter. A new run, a refetch (sort, filter, Fetch more) or closing the tab with
    pending changes asks first. Load from File is not offered in results.
55. **Visual explain:** Explain runs `EXPLAIN FORMAT=JSON` (MySQL, MariaDB) or `EXPLAIN (FORMAT JSON)` (PostgreSQL)
    and shows a tree in a result tab: operation, table and access method, key and condition, cost with a bar
    relative to the most expensive node, and rows. Full table scans, file sorts and temporary tables are marked ⚠.
    Raw JSON and Copy are buttons. When the JSON cannot be read the error points to Explain Plan (Raw), which shows
    plain `EXPLAIN` as a grid. Explain Analyze is not offered (it runs the statement).
56. **Sums of selected cells** are worked out in the webview on the exact text: decimals and whole numbers as
    scaled BigInt, so `DECIMAL` and `BIGINT` sums are exact; the average has 6 more decimals than the inputs,
    rounded half away from zero. Values with an exponent make the result approximate (marked ≈). Text cells only
    count. Nothing shows for fewer than 2 cells; more than 200 000 cells show the count only.
57. **Foreign-key navigation:** Go to Referenced Row on a column of a foreign key opens the referenced table in a
    table editor filtered with WHERE on the key values; Show Referencing Rows… lists the keys that point to the
    row's table (those over the column first) and opens the chosen table filtered the same way. Virtual relations
    from ER diagrams count as foreign keys. Referencing tables are looked up in the same schema only. A NULL key
    value or a key column missing from the row says so instead. An open editor of the target table takes the new
    filter (asking first if it has pending changes).
58. **System schemas** (`information_schema`, `mysql`, `performance_schema`, `sys`; `pg_catalog` and
    `information_schema` on PostgreSQL) are flagged by the dialect and left out of Go to Table or View.
59. **Go to Table or View** searches only connected sessions, so it never asks for a password; with none connected it
    first asks which connection to open. It loads the table lists of the visible non-system schemas, four at a time,
    and fills the list as they arrive. Enter opens the table editor; the item buttons show the DDL or open a console
    with a SELECT.
60. **Generate** (explorer submenu) opens a console with a statement template: SELECT for tables and views; INSERT
    (without generated and auto-increment columns), UPDATE (non-key columns set, WHERE on the row key) and DELETE
    (WHERE on the row key) for tables. Without a row key all columns go in the WHERE. Values are `:column`
    parameters (decision 19), or `?` for names that are not plain identifiers.
