'use strict';
// Dialect registry. Everything outside src/dialect/ reaches database specifics only through these objects.

const dialects = {
    mysql: require('./mysql'),
    postgres: require('./pg'),
};

function getDialect(id) {
    const d = dialects[id || 'mysql'];
    if (!d) {
        throw new Error(`Unknown database type: ${id}`);
    }
    return d;
}

module.exports = { getDialect, dialects };
