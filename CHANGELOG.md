# Changelog

## Unreleased

- First development version (M1): connections with SSL and SecretStorage, Test Connection, Database Client import,
  explorer tree, SQL consoles with statement splitter, results panel with a virtual grid, cancel, query history.

### Fixed

- A saved empty password no longer makes Run Script hang: SecretStorage returns `''` as missing, so the empty password
  is stored with a marker and read back as empty.
- Disconnect now closes the session, collapses the connection node and drops its cached children.
- Closing a connection on purpose no longer logs "write after end" as a lost connection.
