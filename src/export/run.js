'use strict';
// Streams the rows of a query into an export writer and a file, without holding the result in memory.

const { createWriter } = require('./writers');

/**
 * @param {object} p
 * @param {import('../session').Session} p.session
 * @param {string} p.key  connection to run on (an export has its own)
 * @param {string} [p.schema]
 * @param {string} p.sql
 * @param {string} p.format
 * @param {object} p.options  writer options
 * @param {import('./output').Output} p.out
 * @param {(rows: number) => void} [p.onProgress]
 * @returns {Promise<{rows: number}>}
 */
async function exportQuery(p) {
    const dialect = p.session.dialect;
    let writer = null;
    let count = 0;
    let sets = 0;
    await p.session.run(p.key, p.sql, {
        schema: p.schema,
        onColumns: columns => {
            sets++;
            if (sets === 1) {
                writer = createWriter(p.format, columns, p.options, dialect);
                return p.out.write(writer.start());
            }
            return undefined;
        },
        onRows: async rows => {
            if (sets !== 1) {
                return;
            }
            await p.out.write(writer.rows(rows));
            count += rows.length;
            if (p.onProgress) {
                p.onProgress(count);
            }
        },
        onOk: () => {},
    });
    if (!writer) {
        throw new Error('The statement returned no rows to export.');
    }
    await p.out.write(writer.end());
    return { rows: count };
}

module.exports = { exportQuery };
