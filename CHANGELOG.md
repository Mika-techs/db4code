# Changelog

## Unreleased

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
- SSL mode `verify-full` now checks the server's host name (mysql2 ignored the check before). With an IP address as
  host it stops with an error that asks for the host name or `verify-ca`.
