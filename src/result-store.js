'use strict';
// What the results panel shows, kept on the host: every open result with the events that built it, and the recent
// output messages. A new run drops the results that are not pinned.

const MAX_MESSAGES = 1000;

class ResultStore {
    constructor() {
        this.results = new Map(); // id -> { id, events, pinned, spec, rowCount, truncated, done }
        this.messages = [];
    }

    add(event) {
        const r = event.resultId ? this.results.get(event.resultId) : null;
        switch (event.type) {
            case 'run-start':
                for (const [id, x] of this.results) {
                    if (!x.pinned) {
                        this.results.delete(id);
                    }
                }
                break;
            case 'result-start':
                this.results.set(event.resultId, {
                    id: event.resultId, events: [event], pinned: false, spec: null, rowCount: 0, truncated: false,
                    done: false,
                });
                break;
            case 'result-reset':
                if (r) {
                    r.events = [{ ...r.events[0], columns: event.columns, orderBy: event.orderBy, where: event.where }];
                    r.done = false;
                }
                break;
            case 'rows':
                if (r) {
                    r.events.push(event);
                }
                break;
            case 'result-end':
                if (r) {
                    r.events.push(event);
                    r.done = true;
                    r.rowCount = event.rowCount;
                    r.truncated = event.truncated;
                }
                break;
            case 'message':
                this.messages.push(event);
                if (this.messages.length > MAX_MESSAGES) {
                    this.messages.splice(0, this.messages.length - MAX_MESSAGES);
                }
                break;
        }
    }

    get(id) {
        return this.results.get(id) || null;
    }

    pin(id, pinned) {
        const r = this.results.get(id);
        if (r) {
            r.pinned = Boolean(pinned);
        }
    }

    close(id) {
        this.results.delete(id);
    }

    /** Everything the webview needs to rebuild itself. */
    snapshot() {
        return {
            messages: this.messages,
            results: [...this.results.values()].map(r => ({ pinned: r.pinned, events: r.events })),
        };
    }
}

module.exports = { ResultStore };
