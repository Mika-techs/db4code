# DB4Code

A MySQL / MariaDB and PostgreSQL database tool window for VS Code, modeled on the Database tool window of JetBrains IDEs.

**Status: early version.** Feedback and bug reports are welcome on
[GitHub](https://github.com/Mika-techs/db4code/issues).

## What works

- **Connections**: host, port, user, default schema, color, read-only and production flags, schema filter, connect
  timeout, SQL run at session start, SSL modes `disabled` … `verify-full` with CA / client certificate / key files.
  Passwords are kept only in VS Code's SecretStorage (an empty password can be saved too). **Test Connection** shows
  the server version, the SSL cipher and the time taken. Definitions are stored per user or in `.vscode/db4code.json`
  for the workspace.
- **PostgreSQL 13+** (Azure Database for PostgreSQL Flexible Server included) next to MySQL 8 and MariaDB 10.6+:
  every feature below works on both. The explorer shows connection → databases → schemas, with a database filter;
  each database gets its own connections. Sequences, materialized views, partitioned and foreign tables, enums,
  identity columns and `$1` parameters are supported.
- **SSH tunnel** with password, private key or SSH agent; the server's host key is checked.
- **Import** from a Database Client export (`database-client-config.json`) or IntelliJ (`.idea/dataSources.xml`).
- **Database Explorer**: connection → schema → Tables / Views / Routines / Triggers / Events → Columns / Indexes /
  Foreign keys / Triggers, loaded lazily with one query per level and schema. New Console, Generate SELECT / INSERT /
  UPDATE / DELETE (with `:column` parameters), Show DDL, Copy Name, Refresh, Connect / Disconnect / Reconnect.
- **Go to Table or View…** (`Ctrl+Alt+Shift+N`, or the search icon above the explorer) finds a table or view by name
  in every connected database and opens it, its DDL, or a console with a SELECT.
- **SQL consoles**: any `.sql` file can be bound to a connection and schema. Click the connection in the status bar
  to change the schema (or pick another connection). `Ctrl+Enter` runs the statement at the cursor or the selection,
  `Ctrl+Shift+Enter` or `F5` the whole script, `Alt+Enter` shows the query plan as a tree with costs and rows, full
  scans and file sorts marked (**Explain Plan (Raw)** shows the plain `EXPLAIN` grid). CodeLens "Run" / "Explain" above each
  statement; in a file without a connection the first Run asks for one. `DELIMITER` and `BEGIN … END` bodies are
  handled. SELECTs without `LIMIT` get `LIMIT 500` (setting `db4code.resultLimit`). Stop cancels with `KILL QUERY`.
- **Results** panel: one tab per result set plus an Output tab with messages and errors (click the line to jump).
  A new run replaces the tabs that are not pinned. Virtual grid, resizable columns, cell / row / column selection,
  `Ctrl+C` copies TSV that pastes into spreadsheets. `BIGINT`, `DECIMAL` and dates are shown exactly as the server
  sends them; `NULL` is shown apart from `'NULL'`.
  - **Fetch more** loads the next rows. The arrow at the right of a column header sorts on the server (`Ctrl+click`
    adds a column); the **WHERE** field filters on the server.
  - **Record** shows one row vertically. Double-click or `Shift+Enter` opens a value: text, indented JSON, images,
    hex, or save to a file.
  - Right-click: **Copy As** TSV, CSV, JSON, Markdown, SQL `INSERT`s or SQL `IN` list.
  - Selecting several cells shows their sum, average, minimum, maximum and count under the grid (exact for
    `DECIMAL` and `BIGINT`).
  - A SELECT of one table that includes the table's key can be **edited in place** with the same keys as the table
    editor; **Submit** previews the statements and loads the result again.
  - Right-click **Go to Referenced Row** / **Show Referencing Rows…** follows a foreign key (or a virtual relation
    from an ER diagram) and opens the other table filtered to the matching rows. The table editor has the same.
- **Table editor**: **Open Table** (explorer context menu or the table icon) shows a table's rows in an editor tab.
  Double-click, `F2`, `Enter` or typing edits a cell; `Ctrl+Alt+N` / `Ctrl+Alt+D` set NULL / DEFAULT; `Alt+Insert`
  adds a row, `Ctrl+D` clones one, `Delete` marks rows for deletion, `Ctrl+Alt+Z` reverts the selection; pasted TSV
  fills cells. **Submit** (`Ctrl+Enter`) previews the statements and runs them in one transaction with parameters.
  Rows are found again by the primary key (or a NOT NULL unique key); if one is gone, nothing is saved. BLOB and text
  values can be loaded from a file.
- **Writing SQL**: completion of keywords, functions, schemas, tables and columns, aware of aliases, CTEs and
  subqueries; hover on a table or column shows its definition; `F12` (Go to Definition) opens the DDL;
  `Shift+Alt+F` formats the file or the selection (keyword case: `db4code.keywordCase`).
- **Table designer**: **Modify Table…** and **New Table…** edit columns, indexes, foreign keys and options; the
  generated `ALTER TABLE` / `CREATE TABLE` is shown first and can be run, copied or opened in a console.
- **ER diagram** of a schema or of selected tables, with drag, zoom, highlighted neighbours, **virtual relations**
  (for schemas without declared foreign keys) and export to SVG or PNG.
- **Truncate / Drop** from the explorer, each confirmed with a modal that names what is affected.
- **Export** a table or a result to CSV, JSON, SQL `INSERT`s or Markdown (streamed, for any size); **Dump** a
  schema or tables to a `.sql` file (built in, or with `mysqldump` / `pg_dump`); **Import** a CSV file into a table with column
  mapping and preview; **Run SQL File…** with progress.
- **Transactions** per console: `Tx: Auto` / `Tx: Manual` in the status bar, **Commit** (with the number of pending
  statements) and **Rollback**.
- **Parameters**: `:name` and `?` in a statement ask for their values (as SQL: `42`, `'text'`, `NULL`).
- **Safety**: read-only connections refuse writes in the client and run `SET SESSION TRANSACTION READ ONLY`;
  `UPDATE` / `DELETE` without `WHERE` and writes on production connections ask first.
- **Query history** per connection (`DB4Code: Show Query History…`), searchable, open again or run again.

The full plan is in `docs/spec.md` in the source repository.

## Settings

| Setting | Default | |
|---|---|---|
| `db4code.resultLimit` | 500 | `LIMIT` added to console SELECTs without one; 0 turns it off |
| `db4code.pageSize` | 500 | rows per page in the table editor |
| `db4code.keywordCase` | `upper` | keyword case for formatting and completion: `upper` / `lower` / `preserve` |
| `db4code.confirmDmlWithoutWhere` | true | ask before `UPDATE` / `DELETE` without `WHERE` |
| `db4code.history.maxEntries` | 5000 | |
| `db4code.log` | `statements` | output channel: `off` / `statements` / `all` |
| `db4code.nullDisplay` | `<null>` | |

## Development

```sh
npm install
node --test test/*.test.js        # unit tests
node --test test/it/*.test.js     # Docker mysql:8.4 / mariadb:10.11 / postgres:13 / postgres:17, skipped without Docker
npx @vscode/vsce package          # builds db4code-<version>.vsix
```

The ER diagram uses [elkjs](https://github.com/kieler/elkjs) (EPL-2.0), included in `media/vendor/`.

DB4Code is an independent project and not affiliated with JetBrains.
