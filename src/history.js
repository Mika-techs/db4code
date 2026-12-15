'use strict';
// Query history: SQL, time, duration, rows, success, per connection. Kept in one JSON file in globalStorage, newest
// last, trimmed to the configured maximum. Writes are debounced so a script with many statements writes once.

const fs = require('fs');
const path = require('path');

class History {
    constructor(file, opts = {}) {
        this.file = file;
        this.max = opts.max || 5000;
        this.delay = opts.delay === undefined ? 500 : opts.delay;
        this.entries = [];
        this.timer = null;
        this.loaded = false;
    }

    load() {
        if (this.loaded) {
            return;
        }
        this.loaded = true;
        try {
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (Array.isArray(data)) {
                this.entries = data.slice(-this.max);
            }
        } catch {
            this.entries = [];
        }
    }

    /** @param {{connectionId, schema, sql, ms, rows, ok, error}} e */
    add(e) {
        this.load();
        const entry = {
            time: e.time || new Date().toISOString(),
            connectionId: e.connectionId,
            schema: e.schema || '',
            sql: String(e.sql),
            ms: e.ms == null ? null : Math.round(e.ms),
            rows: e.rows == null ? null : e.rows,
            ok: e.ok !== false,
            error: e.error || '',
        };
        this.entries.push(entry);
        if (this.entries.length > this.max) {
            this.entries.splice(0, this.entries.length - this.max);
        }
        this.schedule();
        return entry;
    }

    /** Newest first, optionally limited to a connection and filtered by words that must all occur in the SQL. */
    search(text, connectionId) {
        this.load();
        const needles = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
        const out = [];
        for (let i = this.entries.length - 1; i >= 0; i--) {
            const e = this.entries[i];
            if (connectionId && e.connectionId !== connectionId) {
                continue;
            }
            const sql = e.sql.toLowerCase();
            if (needles.every(n => sql.includes(n))) {
                out.push(e);
            }
        }
        return out;
    }

    removeConnection(connectionId) {
        this.load();
        this.entries = this.entries.filter(e => e.connectionId !== connectionId);
        this.schedule();
    }

    schedule() {
        if (this.delay === 0) {
            this.flush();
            return;
        }
        if (!this.timer) {
            this.timer = setTimeout(() => {
                this.timer = null;
                this.flush();
            }, this.delay);
        }
    }

    flush() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.entries));
        fs.renameSync(tmp, this.file);
    }
}

module.exports = { History };
