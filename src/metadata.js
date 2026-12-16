'use strict';
// Metadata cache per connection. Each level loads with one query per schema (all tables of a schema, all columns of
// a schema, …), never per table, so opening a schema with hundreds of tables stays cheap. Concurrent requests for the
// same level share one query.

const LEVELS = ['tables', 'columns', 'indexes', 'foreignKeys', 'routines', 'triggers', 'events', 'sequences'];
const LOADERS = {
    tables: 'listTables',
    columns: 'listColumns',
    indexes: 'listIndexes',
    foreignKeys: 'listForeignKeys',
    routines: 'listRoutines',
    triggers: 'listTriggers',
    events: 'listEvents',
    sequences: 'listSequences',
};

class MetadataCache {
    /**
     * @param {object} dialect
     * @param {() => Promise<{query: Function, flavor: string}>} getDb
     */
    constructor(dialect, getDb) {
        this.dialect = dialect;
        this.getDb = getDb;
        this.schemaList = null;
        this.databaseList = null;
        this.bySchema = new Map(); // schema -> { level -> Promise<array> }
    }

    schemas() {
        if (!this.schemaList) {
            this.schemaList = this.getDb().then(db => this.dialect.listSchemas(db));
            this.schemaList.catch(() => {
                this.schemaList = null;
            });
        }
        return this.schemaList;
    }

    /** Databases of the server, for dialects with a database level (PostgreSQL). */
    databases() {
        if (!this.databaseList) {
            this.databaseList = this.getDb().then(db => this.dialect.listDatabases(db));
            this.databaseList.catch(() => {
                this.databaseList = null;
            });
        }
        return this.databaseList;
    }

    /** The schema list if it was loaded (or is loading), else null; never queries. */
    peekSchemas() {
        return this.schemaList ? this.schemaList.catch(() => null) : null;
    }

    level(schema, level) {
        if (!LOADERS[level]) {
            throw new Error(`Unknown metadata level: ${level}`);
        }
        let entry = this.bySchema.get(schema);
        if (!entry) {
            entry = {};
            this.bySchema.set(schema, entry);
        }
        if (!entry[level]) {
            // a level the dialect does not have (MySQL sequences, PostgreSQL events) is empty
            const load = this.dialect[LOADERS[level]];
            const p = load ? this.getDb().then(db => load(db, schema)) : Promise.resolve([]);
            entry[level] = p;
            p.catch(() => {
                if (entry[level] === p) {
                    delete entry[level];
                }
            });
        }
        return entry[level];
    }

    /** Items of a level that belong to one table (columns, indexes, foreign keys, triggers). */
    async forTable(schema, table, level) {
        const all = await this.level(schema, level);
        return all.filter(x => x.table === table);
    }

    /** Already loaded data of a level, or null; never queries. For completion and hover. */
    async peek(schema, level) {
        const entry = this.bySchema.get(schema);
        return entry && entry[level] ? entry[level].catch(() => null) : null;
    }

    invalidate(schema) {
        if (schema === undefined) {
            this.schemaList = null;
            this.databaseList = null;
            this.bySchema.clear();
        } else {
            this.bySchema.delete(schema);
        }
    }

    invalidateTable(schema) {
        // Levels are loaded per schema, so refreshing one table reloads its schema's column-level data, but keeps
        // the table list (the table itself is still there).
        const entry = this.bySchema.get(schema);
        if (entry) {
            for (const level of LEVELS) {
                if (level !== 'tables') {
                    delete entry[level];
                }
            }
        }
    }
}

module.exports = { MetadataCache, LEVELS };
