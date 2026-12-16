# Changelog

## Unreleased

## 0.1.0 (2026-12-16)

- First development version (M1): connections with SSL and SecretStorage, Test Connection, Database Client import,
  explorer tree, SQL consoles with statement splitter, results panel with a virtual grid, cancel, query history.
- Results (M2): Fetch more; sort on the server with the arrow in a column header (Ctrl+click adds a column); WHERE
  filter above the grid; several result tabs that can be pinned and closed; record view; open a value with
  double-click or Shift+Enter (text, indented JSON, image, hex, save to file); Copy As TSV / CSV / JSON / Markdown /
  SQL INSERT / SQL IN from the context menu.
- The grid draws only the visible rows and columns and keeps rows that stay in view while scrolling.
- Transactions per console: Auto / Manual in the status bar, Commit (with the number of pending statements) and
  Rollback; asks before a console or connection with an open transaction goes away.
- `:name` and `?` parameters in console statements ask for their values and remember them per console.
- Table editor (M3): **Open Table** on a table or view opens its rows in an editor tab with the same paging, sort
  and WHERE filter as results. Edit cells (double-click, `F2`, `Enter` or typing), paste TSV, Set NULL / DEFAULT,
  Add Row, Clone Row, Delete Rows, Revert, and Load from File… for BLOB and text columns. Changed cells, new rows
  and deleted rows are marked until **Submit** (`Ctrl+Enter`), which shows the statements first and runs them in one
  transaction as prepared statements; a row that was changed or deleted in the meantime rolls everything back and
  is named. Values are checked against the column type before anything runs. Tables without a primary key or a
  NOT NULL unique key, views and read-only connections open read-only with a banner saying why. Closing a tab with
  changes asks to submit or discard them.
- Writing SQL (M4): completion of keywords, functions, schemas, tables and columns by position in the statement,
  with aliases, CTEs, derived tables and correlated subqueries (`SELECT t. FROM tarif t` offers the columns of
  `tarif`); hover on tables and columns; Go to Definition opens the DDL; Format Document / Selection with
  sql-formatter, statement by statement, leaving `DELIMITER` blocks and stored programs alone.
- DDL (M5): **Modify Table…** / **New Table…** open a table designer (columns, indexes, foreign keys, options)
  that previews the ALTER TABLE / CREATE TABLE statements before running them, never recreating the table.
  **Truncate…** and **Drop…** in the explorer ask with a modal that names the objects. **ER Diagram** on a schema
  or tables: ELK layout, draggable tables with saved positions, zoom and pan, column details, highlighted
  neighbours, virtual relations for schemas without foreign keys, export as SVG or PNG.
- Data in and out (M6): **Export Data…** / results **Export…** to CSV, JSON, SQL INSERTs or Markdown, streamed;
  **Dump to SQL File…** built in or with mysqldump; **Import Data from CSV…** with column mapping, preview and
  error handling; **Run SQL File…** for files of any size with progress; **SSH tunnel** (password, key or agent,
  host key check) in the connection dialog; **Import from IntelliJ** (`.idea/dataSources.xml`).
- PostgreSQL (M7): PostgreSQL 13+ and Azure Flexible Server with every feature: explorer with databases, schemas,
  sequences and materialized views; consoles with `search_path`, dollar-quoted bodies and `$1` parameters; results
  read through a cursor; table editor; completion; designer with identity columns and index methods, applied in one
  transaction; ER diagram; export; dump built in (enums and domains included) or with `pg_dump`; CSV import; SSH.
- IntelliJ parity (M8): console results of one table that include its key can be edited in place (same keys,
  preview and transaction as the table editor); **Go to Referenced Row** / **Show Referencing Rows…** in results and
  the table editor, also through virtual relations; sum, average, minimum, maximum and count of the selected cells
  under every grid, exact for DECIMAL and BIGINT; **Explain** shows the plan as a tree with costs, rows and marked
  full scans (**Explain Plan (Raw)** keeps the grid); **Go to Table or View…** (`Ctrl+Alt+Shift+N`) across the
  connected databases; **Generate INSERT / UPDATE / DELETE** next to SELECT, with `:column` parameters.
- `F5` runs the whole SQL file. "Run" / "Explain" lenses show in every SQL file; the first Run in a file without a
  connection asks for one. Clicking the connection in the status bar starts with the schemas of that connection.

### Fixed

- A saved empty password no longer makes Run Script hang: SecretStorage returns `''` as missing, so the empty password
  is stored with a marker and read back as empty.
- Disconnect now closes the session, collapses the connection node and drops its cached children.
- Closing a connection on purpose no longer logs "write after end" as a lost connection.
- The row-number column and the header no longer drift apart when a result grows past 999 rows.
- Column widths follow the content again (they were only measured for results of up to 200 rows).
- Copying from the grid goes through the browser's copy event, so it reaches the system clipboard on Wayland too.
- Double-clicking a cell opens its value.
- "Copy As SQL INSERTs" builds its statements in the dialect, like all other SQL.
- SSL mode `verify-full` now checks the server's host name (mysql2 ignored the check before). With an IP address as
  host it stops with an error that asks for the host name or `verify-ca`.
- ER diagram: relations are routed by ELK with right angles round the tables, from the FK column's row to the key
  column's row, instead of curves through other tables. Diagrams saved before keep their table positions and
  need Re-layout once to get the routes.
