'use strict';
// A file to export into, with the chosen encoding and backpressure: `write` waits while the file catches up.

const fs = require('fs');
const { once } = require('events');

const ENCODINGS = { utf8: 'UTF-8', 'utf8-bom': 'UTF-8 with BOM (Excel)', latin1: 'ISO-8859-1' };

class Output {
    /** @param {string} file  @param {'utf8'|'utf8-bom'|'latin1'} encoding */
    constructor(file, encoding = 'utf8') {
        this.encoding = encoding;
        this.stream = fs.createWriteStream(file);
        this.bytes = 0;
        this.failed = null;
        this.stream.on('error', err => {
            this.failed = err;
        });
        if (encoding === 'utf8-bom') {
            this.stream.write('﻿');
        }
    }

    async write(text) {
        if (this.failed) {
            throw this.failed;
        }
        if (!text) {
            return;
        }
        // ISO-8859-1 cannot hold every character; those become "?"
        const buf = this.encoding === 'latin1'
            ? Buffer.from(text.replace(/[^\u0000-ÿ]/g, '?'), 'latin1') : Buffer.from(text, 'utf8');
        this.bytes += buf.length;
        if (!this.stream.write(buf)) {
            await once(this.stream, 'drain');
        }
    }

    async close() {
        await new Promise((resolve, reject) => this.stream.end(err => (err ? reject(err) : resolve())));
        if (this.failed) {
            throw this.failed;
        }
    }
}

module.exports = { Output, ENCODINGS };
